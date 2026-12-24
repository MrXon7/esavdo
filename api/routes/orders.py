import logging
from typing import List, Optional
from datetime import datetime
from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy import select
from sqlalchemy.orm import selectinload
from sqlalchemy.ext.asyncio import AsyncSession
from pydantic import BaseModel, Field

from core.database import get_db
from core.cache import invalidate_catalog_cache
from api.deps import get_current_user
from api.utils import get_safe_image_id
from models.user import User
from models.product import Product
from models.cart import CartItem
from models.order import Order, OrderItem, OrderStatus
from bot.services.notifier import notify_admin_new_order

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/orders", tags=["Orders"])


class CreateOrderRequest(BaseModel):
    address: str = Field(..., min_length=3, max_length=500)
    phone: str = Field(..., min_length=7, max_length=50)
    payment_type: str = Field(default="cash", max_length=20)
    notes: Optional[str] = Field(default=None, max_length=1000)
    receipt_image: Optional[str] = Field(default=None, max_length=15_000_000)


class OrderItemDetailSchema(BaseModel):
    id: int
    product_id: Optional[int] = None
    product_name: str
    quantity: int
    price_at_order_time: float
    image_file_id: Optional[str] = None

    model_config = {"from_attributes": True}


class OrderDetailResponse(BaseModel):
    id: int
    status: str
    address: str
    phone: str
    payment_type: str
    total_price: float
    notes: Optional[str] = None
    created_at: datetime
    updated_at: datetime
    items: List[OrderItemDetailSchema] = []

    model_config = {"from_attributes": True}


@router.post("", response_model=OrderDetailResponse, status_code=status.HTTP_201_CREATED)
async def create_order(
    req: CreateOrderRequest,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    """
    Checkout current user's cart items into a new pending order.
    Notifies admin group with inline confirmation buttons.
    """
    # 1. Fetch user's cart
    result = await db.execute(
        select(CartItem)
        .where(CartItem.user_id == current_user.id)
        .options(selectinload(CartItem.product).selectinload(Product.images))
    )
    cart_items = result.scalars().all()

    if not cart_items:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Savatingiz bo'sh. Buyurtma berish uchun mahsulot tanlang.",
        )

    # Lock product rows to prevent concurrent stock overselling
    product_ids = [item.product_id for item in cart_items if item.product_id is not None]
    if product_ids:
        await db.execute(
            select(Product)
            .where(Product.id.in_(product_ids))
            .with_for_update()
        )
        for item in cart_items:
            if item.product:
                await db.refresh(item.product)

    # 2. Calculate total and check product availability and stock
    total_price = 0.0
    for item in cart_items:
        if not item.product or not item.product.is_active:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"Savatdagi ayrim mahsulotlar mavjud emas yoki faol emas.",
            )
        unit_str = getattr(item.product, "unit", "dona")
        if item.quantity > item.product.stock_quantity:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"'{item.product.name}' mahsulotidan omborda faqat {item.product.stock_quantity} {unit_str} qolgan. Iltimos, miqdorni kamaytiring.",
            )
        total_price += float(item.product.price) * item.quantity

    # Update user phone if empty
    if req.phone and not current_user.phone:
        current_user.phone = req.phone

    # 3. Create Order
    new_order = Order(
        user_id=current_user.id,
        status=OrderStatus.PENDING.value,
        address=req.address.strip(),
        phone=req.phone.strip(),
        payment_type=req.payment_type.strip(),
        total_price=total_price,
        notes=req.notes.strip() if req.notes else None,
    )
    db.add(new_order)
    await db.flush()  # to obtain new_order.id

    # 4. Create OrderItems, deduct stock, and clear cart
    created_items = []
    for item in cart_items:
        # Deduct stock quantity
        item.product.stock_quantity = max(0, item.product.stock_quantity - item.quantity)
        oi = OrderItem(
            order_id=new_order.id,
            product_id=item.product_id,
            quantity=item.quantity,
            price_at_order_time=item.product.price,
        )
        db.add(oi)
        created_items.append((oi, item))
        await db.delete(item)

    await db.flush()  # Populates real auto-increment IDs for all oi

    order_items_response = []
    for oi, item in created_items:
        img_id = (
            item.product.images[0].file_id
            if (item.product and item.product.images)
            else None
        )
        order_items_response.append({
            "id": oi.id,
            "product_id": item.product_id,
            "product_name": item.product.name,
            "quantity": item.quantity,
            "price_at_order_time": float(item.product.price),
            "image_file_id": img_id,
        })

    await db.commit()
    await db.refresh(new_order)
    invalidate_catalog_cache()

    # 5. Extract optional payment receipt image (in-memory only, never stored in DB)
    receipt_bytes = None
    if req.payment_type == "card" and req.receipt_image:
        try:
            import base64
            b64_str = req.receipt_image
            if "," in b64_str:
                b64_str = b64_str.split(",", 1)[1]
            receipt_bytes = base64.b64decode(b64_str)
        except Exception as e:
            logger.warning(f"To'lov cheki rasmini dekod qilishda xatolik: {e}")

    # 6. Send notification to admin group (with receipt photo if available)
    try:
        await notify_admin_new_order(new_order.id, db, receipt_bytes=receipt_bytes)
    except Exception as e:
        logger.error(f"Adminga buyurtma bildirishnomasini yuborishda xatolik: {e}")

    return {
        "id": new_order.id,
        "status": new_order.status,
        "address": new_order.address,
        "phone": new_order.phone,
        "payment_type": new_order.payment_type,
        "total_price": float(new_order.total_price),
        "notes": new_order.notes,
        "created_at": new_order.created_at,
        "updated_at": new_order.updated_at,
        "items": order_items_response,
    }


@router.get("", response_model=List[OrderDetailResponse])
async def get_my_orders(
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    """Retrieve order history for the authenticated user with product images."""
    try:
        result = await db.execute(
            select(Order)
            .where(Order.user_id == current_user.id)
            .options(
                selectinload(Order.items)
                .selectinload(OrderItem.product)
                .selectinload(Product.images)
            )
            .order_by(Order.id.desc())
        )
        orders = result.scalars().all()

        resp = []
        for o in orders:
            try:
                items = []
                for i in o.items:
                    items.append({
                        "id": i.id,
                        "product_id": i.product_id,
                        "product_name": i.product.name if i.product else "O'chirilgan mahsulot",
                        "quantity": i.quantity,
                        "price_at_order_time": float(i.price_at_order_time),
                        "image_file_id": get_safe_image_id(i),
                    })
                resp.append({
                    "id": o.id,
                    "status": o.status,
                    "address": o.address,
                    "phone": o.phone,
                    "payment_type": o.payment_type,
                    "total_price": float(o.total_price),
                    "notes": o.notes,
                    "created_at": o.created_at,
                    "updated_at": o.updated_at,
                    "items": items,
                })
            except Exception as ex:
                logger.warning(f"Buyurtma #{o.id} ni yuklashda xatolik: {ex}")
        return resp
    except Exception as e:
        logger.error(f"get_my_orders xatolik: {e}", exc_info=True)
        raise HTTPException(status_code=500, detail="Buyurtmalar tarixini yuklashda xatolik yuz berdi")


@router.delete("/{order_id}")
async def delete_my_order(
    order_id: int,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    """Delete a completed or cancelled order from user's history."""
    result = await db.execute(
        select(Order).where(Order.id == order_id, Order.user_id == current_user.id)
    )
    order = result.scalar_one_or_none()
    if not order:
        raise HTTPException(status_code=404, detail="Buyurtma topilmadi")

    if order.status not in [OrderStatus.COMPLETED.value, OrderStatus.CANCELLED.value]:
        raise HTTPException(
            status_code=400,
            detail="Faqat yakunlangan yoki bekor qilingan buyurtmalarni o'chirish mumkin",
        )

    await db.delete(order)
    await db.commit()
    return {"status": "success", "message": "Buyurtma tarixdan o'chirildi"}

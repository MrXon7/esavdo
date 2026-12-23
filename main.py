import asyncio
import logging
from contextlib import asynccontextmanager
import httpx
from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles

from core.config import settings
from core.database import engine, AsyncSessionLocal
from models.base import Base
from models.settings import StoreSettings
from bot.bot_instance import bot, dp
from bot.handlers import register_all_handlers

# Import routers
from api.routes.health import router as health_router
from api.routes.webhook import router as webhook_router
from api.routes.images import router as images_router
from api.routes.store import router as store_router
from api.routes.categories import router as categories_router
from api.routes.products import router as products_router
from api.routes.cart import router as cart_router
from api.routes.orders import router as orders_router

# Admin routers
from api.routes.admin.settings import router as admin_settings_router
from api.routes.admin.categories import router as admin_categories_router
from api.routes.admin.products import router as admin_products_router
from api.routes.admin.images import router as admin_images_router
from api.routes.admin.orders import router as admin_orders_router
from api.routes.admin.analytics import router as admin_analytics_router

logging.basicConfig(
    level=logging.DEBUG if settings.DEBUG else logging.INFO,
    format="%(asctime)s - %(name)s - %(levelname)s - %(message)s",
)
logger = logging.getLogger(__name__)


async def self_ping_worker():
    """
    Background worker that pings RENDER_EXTERNAL_URL/health every 5 minutes
    to keep the Render Free tier service awake.
    """
    ping_url = settings.RENDER_EXTERNAL_URL.rstrip("/")
    if not ping_url:
        logger.info("RENDER_EXTERNAL_URL sozlanmagan, self-ping o'chirilgan.")
        return

    health_url = f"{ping_url}/health"
    logger.info(f"Self-ping xizmati ishga tushdi: {health_url} har {settings.SELF_PING_INTERVAL_SECONDS} soniyada.")

    async with httpx.AsyncClient(timeout=10.0) as client:
        while True:
            try:
                await asyncio.sleep(settings.SELF_PING_INTERVAL_SECONDS)
                resp = await client.get(health_url)
                logger.info(f"Self-ping muvaffaqiyatli: {resp.status_code}")
            except asyncio.CancelledError:
                logger.info("Self-ping to'xtatildi.")
                break
            except Exception as e:
                logger.warning(f"Self-ping xatosi: {e}")


@asynccontextmanager
async def lifespan(app: FastAPI):
    # 1. Register aiogram bot handlers
    register_all_handlers(dp)
    logger.info("Aiogram routerlari ro'yxatdan o'tkazildi.")

    # 2. Ensure database tables exist and sync admin from env
    try:
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.create_all)
            
            def run_migrations(sync_conn):
                from sqlalchemy import inspect, text
                inspector = inspect(sync_conn)
                existing_cols = {c["name"] for c in inspector.get_columns("products")}
                logger.info(f"Mavjud 'products' ustunlari: {existing_cols}")
                if "old_price" not in existing_cols:
                    sync_conn.execute(text("ALTER TABLE products ADD COLUMN old_price NUMERIC(14, 2);"))
                    logger.info("Migratsiya: 'old_price' ustuni qo'shildi.")
                if "stock_quantity" not in existing_cols:
                    sync_conn.execute(text("ALTER TABLE products ADD COLUMN stock_quantity INTEGER NOT NULL DEFAULT 100;"))
                    logger.info("Migratsiya: 'stock_quantity' ustuni qo'shildi.")
                if "unit" not in existing_cols:
                    sync_conn.execute(text("ALTER TABLE products ADD COLUMN unit VARCHAR(50) NOT NULL DEFAULT 'dona';"))
                    logger.info("Migratsiya: 'unit' ustuni qo'shildi.")

            await conn.run_sync(run_migrations)
        async with AsyncSessionLocal() as session:
            from core.cache import set_cached_admin_ids
            from models.admin import Admin as AdminModel
            from sqlalchemy import select as sa_select

            # Sync ADMIN_TELEGRAM_ID from env → DB (insert if not exists)
            if settings.ADMIN_TELEGRAM_ID and settings.ADMIN_TELEGRAM_ID != 0:
                existing = await session.execute(
                    sa_select(AdminModel).where(AdminModel.telegram_id == settings.ADMIN_TELEGRAM_ID)
                )
                if not existing.scalar_one_or_none():
                    session.add(AdminModel(telegram_id=settings.ADMIN_TELEGRAM_ID))
                    await session.commit()
                    logger.info(f"Admin {settings.ADMIN_TELEGRAM_ID} bazaga sinxronlandi.")

            # Load all admin IDs into RAM cache
            admin_res = await session.execute(sa_select(AdminModel.telegram_id))
            set_cached_admin_ids(set(row[0] for row in admin_res.fetchall()))
            logger.info("Adminlar ro'yxati xotiraga yuklandi.")
    except Exception as e:
        logger.error(f"Bazani initsializatsiya qilishda xatolik: {e}")

    # 3. Setup Telegram Webhook or Fallback to Background Polling
    webhook_url = settings.effective_webhook_url
    polling_task = None

    if webhook_url and "placeholder" not in settings.BOT_TOKEN:
        try:
            wh_info = await bot.get_webhook_info()
            # If webhook is already pointed to Koyeb, do not hijack it if current service is Render
            if wh_info.url and "koyeb.app" in wh_info.url and "koyeb.app" not in webhook_url:
                logger.info(f"Telegram Webhook allaqachon Koyeb'ga sozlangan ({wh_info.url}). Hijack qilinmadi.")
            elif wh_info.url != webhook_url:
                await bot.set_webhook(
                    url=webhook_url,
                    drop_pending_updates=False,
                    allowed_updates=["message", "callback_query", "my_chat_member"],
                    secret_token=settings.WEBHOOK_SECRET_TOKEN or None,
                )
                logger.info(f"Telegram Webhook o'rnatildi: {webhook_url}")
            else:
                logger.info(f"Telegram Webhook allaqachon sozlangan: {webhook_url}")
        except Exception as e:
            logger.error(f"Webhook o'rnatishda xatolik: {e}")
    elif "placeholder" not in settings.BOT_TOKEN:
        # Neither WEBHOOK_URL nor RENDER_EXTERNAL_URL is configured:
        # Delete any stale/broken external webhook (like tele.goldenherd.com)
        # and start background polling so bot responds immediately!
        try:
            await bot.delete_webhook(drop_pending_updates=False)
            logger.info("Eski webhook o'chirildi. Background Polling ishga tushirilmoqda...")
            polling_task = asyncio.create_task(dp.start_polling(bot, handle_signals=False))
            logger.info("Bot Polling muvaffaqiyatli ishga tushdi!")
        except Exception as e:
            logger.error(f"Polling ishga tushirishda xatolik: {e}")

    # 4. Launch self-ping background task for Render free tier
    ping_task = asyncio.create_task(self_ping_worker())

    yield

    # Shutdown
    ping_task.cancel()
    if polling_task:
        polling_task.cancel()
        try:
            await dp.stop_polling()
        except Exception:
            pass
    try:
        await bot.session.close()
    except Exception:
        pass
    await engine.dispose()
    logger.info("Ilova to'xtatildi.")


app = FastAPI(
    title="Telegram E-Commerce Store API",
    description="Telegram Savdo Do'koni Boti va Mini App uchun backend API",
    version="1.0.0",
    lifespan=lifespan,
)

# CORS configuration - Allow all origins for Telegram Mini App WebViews
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.middleware("http")
async def add_no_cache_headers(request: Request, call_next):
    """Prevent Telegram WebView from aggressively caching static JS and CSS."""
    response = await call_next(request)
    path = request.url.path
    if path.endswith((".js", ".css", ".html")) or path in ("/", "/admin", "/admin/"):
        response.headers["Cache-Control"] = "no-cache, no-store, must-revalidate"
        response.headers["Pragma"] = "no-cache"
        response.headers["Expires"] = "0"
    return response

# 1. API routers (must be registered before static mounts)
app.include_router(health_router)
app.include_router(webhook_router)
app.include_router(images_router)
app.include_router(store_router)
app.include_router(categories_router)
app.include_router(products_router)
app.include_router(cart_router)
app.include_router(orders_router)

# Admin API routers
app.include_router(admin_settings_router)
app.include_router(admin_categories_router)
app.include_router(admin_products_router)
app.include_router(admin_images_router)
app.include_router(admin_orders_router)
app.include_router(admin_analytics_router)

from fastapi.responses import RedirectResponse

@app.get("/admin", include_in_schema=False)
async def redirect_admin():
    return RedirectResponse(url="/admin/")

# 2. Static files mounts for Customer Mini App and Admin Mini App
app.mount("/admin", StaticFiles(directory="frontend-admin", html=True), name="admin-frontend")
app.mount("/", StaticFiles(directory="frontend", html=True), name="customer-frontend")

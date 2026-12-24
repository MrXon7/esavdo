import { api } from "./api.js";
import { cart } from "./cart.js";

const tg = window.Telegram?.WebApp;

// Theme Synchronization & Telegram Mini App Ergonomics
if (tg) {
  tg.ready();
  tg.expand();
  if (typeof tg.disableVerticalSwipes === "function") {
    try { tg.disableVerticalSwipes(); } catch (e) {}
  }
  if (tg.colorScheme) {
    document.documentElement.setAttribute("data-theme", tg.colorScheme);
  }
}

// Hide bottom-nav when mobile keyboard opens on form inputs
const elBottomNav = document.querySelector(".bottom-nav");
document.addEventListener("focusin", (e) => {
  if (elBottomNav && window.innerWidth < 768 && e.target.matches("input, textarea, select")) {
    elBottomNav.classList.add("keyboard-open");
  }
});
document.addEventListener("focusout", (e) => {
  if (elBottomNav && e.target.matches("input, textarea, select")) {
    setTimeout(() => {
      if (!document.activeElement || !document.activeElement.matches("input, textarea, select")) {
        elBottomNav.classList.remove("keyboard-open");
      }
    }, 80);
  }
});

// App State
let currentView = "catalog"; // "catalog" | "cart" | "orders" | "checkout"
let categories = [];
let selectedCategoryId = null;
let allProducts = []; // Client-side cache for 0ms filtering & search
let products = [];
let activeProductModal = null;
let _lastModalOpener = null;
let storeSettings = null;

// Orders client-side cache (60 second TTL)
let _ordersCache = null;
let _ordersCacheTime = 0;
const ORDERS_CACHE_TTL = 60_000; // ms

// DOM Elements
const elBrandLogo = document.getElementById("brand-logo");
const elBrandName = document.getElementById("brand-name");
const elCategories = document.getElementById("categories-slider");
const elProductsGrid = document.getElementById("products-grid");
const elSearchInput = document.getElementById("search-input");
const elCartCountBadge = document.getElementById("cart-count-badge");
const elCartItemsList = document.getElementById("cart-items-list");
const elCartTotalPrice = document.getElementById("cart-total-price");
const elOrdersList = document.getElementById("orders-list");

// Modal Elements
const elProductModal = document.getElementById("product-modal");
const elModalGallery = document.getElementById("modal-gallery");
const elModalTitle = document.getElementById("modal-title");
const elModalPrice = document.getElementById("modal-price");
const elModalDesc = document.getElementById("modal-desc");
const elModalAddBtn = document.getElementById("modal-add-btn");

// Navigation Elements
const navBtns = document.querySelectorAll(".nav-item");
const views = document.querySelectorAll(".view");

// Helper: Image URL
function getImageUrl(fileId) {
  if (!fileId) {
    return 'data:image/svg+xml;utf8,<svg xmlns="http://www.w3.org/2000/svg" width="200" height="200" viewBox="0 0 200 200"><rect width="200" height="200" fill="%23e2e8f0"/><text x="50%" y="50%" dominant-baseline="middle" text-anchor="middle" fill="%2394a3b8" font-size="14" font-family="sans-serif">Rasm yo‘q</text></svg>';
  }
  return `/images/${fileId}`;
}

// ─── Instant Feedback Helpers ──────────────────────────────────────────────
function escapeHtml(str) {
  if (str === null || str === undefined) return "";
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

let toastTimer = null;
function showToast(message, icon = "🛒") {
  let toast = document.getElementById("app-toast");
  if (!toast) {
    toast = document.createElement("div");
    toast.id = "app-toast";
    toast.className = "app-toast";
    document.body.appendChild(toast);
  }
  toast.innerHTML = `<span>${escapeHtml(icon)}</span> <span>${escapeHtml(message)}</span>`;
  toast.classList.add("show");

  triggerHaptic("success");

  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toast.classList.remove("show");
  }, 1600);
}

function triggerHaptic(type = "light") {
  if (tg && tg.HapticFeedback) {
    try {
      if (type === "success") {
        tg.HapticFeedback.notificationOccurred("success");
      } else if (type === "error") {
        tg.HapticFeedback.notificationOccurred("error");
      } else if (type === "medium") {
        tg.HapticFeedback.impactOccurred("medium");
      } else {
        tg.HapticFeedback.impactOccurred("light");
      }
    } catch (e) {}
  }
}

function tgConfirm(message) {
  if (tg && typeof tg.showConfirm === "function") {
    return new Promise((resolve) => {
      try {
        tg.showConfirm(message, (confirmed) => resolve(Boolean(confirmed)));
      } catch (e) {
        resolve(window.confirm(message));
      }
    });
  }
  return Promise.resolve(window.confirm(message));
}

function tgAlert(message) {
  if (tg && typeof tg.showAlert === "function") {
    try {
      tg.showAlert(message);
      return;
    } catch (e) {}
  }
  window.alert(message);
}

// ─── Skeleton Loaders ───────────────────────────────────────────────────────
function renderCategoriesSkeleton() {
  elCategories.innerHTML = `
    <div class="skeleton skeleton-pill" style="width: 75px;"></div>
    <div class="skeleton skeleton-pill" style="width: 90px;"></div>
    <div class="skeleton skeleton-pill" style="width: 80px;"></div>
    <div class="skeleton skeleton-pill" style="width: 70px;"></div>
  `;
}

function renderProductsSkeleton(count = 4) {
  let skeletonsHtml = "";
  for (let i = 0; i < count; i++) {
    skeletonsHtml += `
      <div class="skeleton-card">
        <div class="skeleton skeleton-card-img"></div>
        <div class="skeleton-card-body">
          <div class="skeleton skeleton-text"></div>
          <div class="skeleton skeleton-text short"></div>
          <div class="skeleton skeleton-text price"></div>
          <div class="skeleton skeleton-btn"></div>
        </div>
      </div>
    `;
  }
  elProductsGrid.innerHTML = skeletonsHtml;
}

function renderOrdersSkeleton() {
  elOrdersList.innerHTML = `
    <div class="skeleton-card" style="padding: 16px; margin-bottom: 12px;">
      <div class="skeleton skeleton-text" style="width: 40%; height: 18px; margin-bottom: 12px;"></div>
      <div class="skeleton skeleton-text" style="width: 70%; margin-bottom: 8px;"></div>
      <div class="skeleton skeleton-text" style="width: 50%; margin-bottom: 12px;"></div>
      <div class="skeleton skeleton-text" style="width: 30%; height: 20px;"></div>
    </div>
    <div class="skeleton-card" style="padding: 16px;">
      <div class="skeleton skeleton-text" style="width: 40%; height: 18px; margin-bottom: 12px;"></div>
      <div class="skeleton skeleton-text" style="width: 60%; margin-bottom: 8px;"></div>
      <div class="skeleton skeleton-text" style="width: 30%; height: 20px;"></div>
    </div>
  `;
}

// ─── 1. Initialize Store Settings ───────────────────────────────────────────
async function initStore() {
  try {
    storeSettings = await api.getStoreSettings();
    document.title = storeSettings.store_name;
    elBrandName.textContent = storeSettings.store_name;

    if (storeSettings.currency) {
      cart.setCurrency(storeSettings.currency);
    }

    if (storeSettings.logo_file_id) {
      elBrandLogo.innerHTML = `<img src="${getImageUrl(storeSettings.logo_file_id)}" class="brand-logo" alt="Logo">`;
    } else {
      elBrandLogo.textContent = (storeSettings.store_name || "M")[0].toUpperCase();
    }
  } catch (err) {
    console.error("Store settings fetch error:", err);
  }
}

// ─── 2. Categories ──────────────────────────────────────────────────────────
async function loadCategories() {
  try {
    renderCategoriesSkeleton();
    categories = await api.getCategories();
    renderCategories();
  } catch (err) {
    console.error("Categories load error:", err);
  }
}

function renderCategories() {
  elCategories.innerHTML = "";

  const allPill = document.createElement("button");
  allPill.className = `category-pill ${selectedCategoryId === null ? "active" : ""}`;
  allPill.textContent = "Barchasi";
  allPill.onclick = () => selectCategory(null);
  elCategories.appendChild(allPill);

  for (const cat of categories) {
    const pill = document.createElement("button");
    pill.className = `category-pill ${selectedCategoryId === cat.id ? "active" : ""}`;
    pill.textContent = cat.name;
    pill.onclick = () => selectCategory(cat.id);
    elCategories.appendChild(pill);
  }
}

function selectCategory(id) {
  selectedCategoryId = id;
  renderCategories();
  // 0ms instant client-side filter
  applyFilters();
}

// ─── 3. Products Loading & Instant Filtering ────────────────────────────────
async function loadProducts(silent = false) {
  try {
    if (!silent) renderProductsSkeleton(4);
    // Fetch full active catalog into memory
    const fetched = await api.getProducts();
    allProducts = fetched || [];
    applyFilters();
  } catch (err) {
    if (!silent) {
      console.error("Products load error:", err);
      const errMsg = escapeHtml(err?.message || "Noma'lum xatolik");
      elProductsGrid.innerHTML = `
        <div class="empty-state" style="grid-column: 1 / -1;">
          <div style="margin-bottom: 6px;">Mahsulotlarni yuklashda xatolik yuz berdi</div>
          <div style="font-size: 12px; color: var(--text-secondary); margin-bottom: 12px;">${errMsg}</div>
          <button type="button" class="btn-reset-filters" id="btn-retry-products">Qayta urinish</button>
        </div>
      `;
      const retryBtn = document.getElementById("btn-retry-products");
      if (retryBtn) {
        retryBtn.onclick = () => {
          loadCategories();
          loadProducts(false);
        };
      }
    }
  }
}

function applyFilters() {
  const searchVal = (elSearchInput.value || "").trim().toLowerCase();
  let res = allProducts;

  if (selectedCategoryId !== null) {
    res = res.filter((p) => p.category_id === selectedCategoryId);
  }

  if (searchVal) {
    res = res.filter(
      (p) =>
        (p.name || "").toLowerCase().includes(searchVal) ||
        (p.description || "").toLowerCase().includes(searchVal)
    );
  }

  products = res;
  renderProducts();
}

function renderProducts() {
  if (!products.length) {
    const hasFilter = Boolean((elSearchInput.value || "").trim()) || selectedCategoryId !== null;
    elProductsGrid.innerHTML = `
      <div class="empty-state" style="grid-column: 1 / -1;">
        <div class="empty-icon">🔍</div>
        <div style="font-weight: 600; font-size: 15px; margin-bottom: 4px;">Hech narsa topilmadi</div>
        <div style="font-size: 13px;">Boshqa kategoriya yoki qidiruv so'zini sinab ko'ring</div>
        ${hasFilter ? `<button type="button" class="btn-reset-filters" id="btn-reset-filters">Barcha mahsulotlarni ko'rish</button>` : ""}
      </div>
    `;
    const resetBtn = document.getElementById("btn-reset-filters");
    if (resetBtn) {
      resetBtn.onclick = () => {
        elSearchInput.value = "";
        if (elSearchClearBtn) elSearchClearBtn.style.display = "none";
        selectedCategoryId = null;
        renderCategories();
        applyFilters();
      };
    }
    return;
  }

  elProductsGrid.innerHTML = "";
  for (const p of products) {
    const card = document.createElement("div");
    card.className = "product-card";
    card.dataset.cardProdid = p.id;

    const firstImage = p.images && p.images.length > 0 ? p.images[0].file_id : null;
    const imgUrl = getImageUrl(firstImage);
    const photoBadge = p.images && p.images.length > 1
      ? `<span class="thumb-photos-badge">📷 ${p.images.length}</span>`
      : "";

    let discountBadge = "";
    if (p.old_price && p.old_price > p.price) {
      const discountPct = Math.round((1 - p.price / p.old_price) * 100);
      discountBadge = `<span class="badge-discount">-${discountPct}%</span>`;
    }

    const isOutOfStock = p.stock_quantity !== undefined && p.stock_quantity <= 0;
    const isLowStock = p.stock_quantity !== undefined && p.stock_quantity > 0 && p.stock_quantity <= 5;
    const stockBadge = isOutOfStock
      ? `<span class="badge-out-of-stock">Tugagan</span>`
      : isLowStock
      ? `<span class="badge-low-stock">Kam qoldi (${p.stock_quantity})</span>`
      : "";

    const unitHtml = p.unit ? ` <span class="product-unit">/ ${escapeHtml(p.unit)}</span>` : "";

    let priceHtml = "";
    if (p.old_price && p.old_price > p.price) {
      priceHtml = `
        <div class="product-price-row">
          <span class="product-price">${cart.formatPrice(p.price)}${unitHtml}</span>
          <span class="product-old-price">${cart.formatPrice(p.old_price)}</span>
        </div>
      `;
    } else {
      priceHtml = `<div class="product-price">${cart.formatPrice(p.price)}${unitHtml}</div>`;
    }

    card.innerHTML = `
      <div class="product-thumb-wrapper">
        <img src="${escapeHtml(imgUrl)}" class="product-thumb" alt="${escapeHtml(p.name)}" loading="lazy" />
        ${photoBadge}
        ${discountBadge}
        ${stockBadge}
      </div>
      <div class="product-details">
        <div class="product-title">${escapeHtml(p.name)}</div>
        ${priceHtml}
        <div class="card-action-box" data-action-prodid="${p.id}"></div>
      </div>
    `;

    card.onclick = () => openProductModal(p);
    elProductsGrid.appendChild(card);

    // Initial render of this card's action button
    updateCardActionUI(p.id);
  }
}

/**
 * In-place update of a single product card's action button.
 * NEVER destroys or re-renders the rest of the 50 product cards! (0ms)
 */
function updateCardActionUI(productId) {
  const box = document.querySelector(`[data-action-prodid="${productId}"]`);
  if (!box) return;

  const prod = allProducts.find((x) => x.id === Number(productId));
  const qtyInCart = cart.getItemQuantity(productId);

  if (prod && prod.stock_quantity !== undefined && prod.stock_quantity <= 0) {
    box.innerHTML = `
      <button class="btn-add-cart btn-disabled" style="font-size:12px; padding:7px 10px;" disabled onclick="event.stopPropagation()">
        Mavjud emas
      </button>
    `;
    return;
  }

  if (qtyInCart > 0) {
    box.innerHTML = `
      <div class="qty-counter" onclick="event.stopPropagation()">
        <button class="qty-btn btn-dec" data-prodid="${productId}">−</button>
        <span class="qty-val">${qtyInCart}</span>
        <button class="qty-btn btn-inc" data-prodid="${productId}">+</button>
      </div>
    `;

    box.querySelector(".btn-dec").onclick = (e) => {
      e.stopPropagation();
      const currentQty = cart.getItemQuantity(productId);
      const newQty = Math.max(0, currentQty - 1);
      triggerHaptic("light");
      cart.setQuantity(productId, newQty);
      updateCardActionUI(productId);
    };

    box.querySelector(".btn-inc").onclick = (e) => {
      e.stopPropagation();
      const currentQty = cart.getItemQuantity(productId);
      if (prod && prod.stock_quantity !== undefined && currentQty >= prod.stock_quantity) {
        showToast(`Omborda faqat ${prod.stock_quantity} ${prod.unit || 'dona'} mavjud`);
        triggerHaptic("error");
        return;
      }
      const newQty = currentQty + 1;
      triggerHaptic("light");
      cart.setQuantity(productId, newQty);
      updateCardActionUI(productId);
    };
  } else {
    box.innerHTML = `
      <button class="btn-add-cart btn-add" data-prodid="${productId}" onclick="event.stopPropagation()">
        🛒 Savatga
      </button>
    `;

    const btn = box.querySelector(".btn-add");
    btn.onclick = (e) => {
      e.stopPropagation();
      btn.textContent = "✓ Qo'shildi";
      btn.classList.add("added");
      btn.disabled = true;

      showToast(prod ? `${prod.name} savatga qo'shildi` : "Mahsulot savatga qo'shildi");
      cart.add(productId, 1, prod);

      setTimeout(() => {
        updateCardActionUI(productId);
      }, 350);
    };
  }
}

// ─── 4. Product Modal ───────────────────────────────────────────────────────
function openProductModal(prod) {
  activeProductModal = prod;

  const images = prod.images || [];

  if (images.length > 1) {
    // Multi-image Carousel
    let slidesHtml = "";
    let dotsHtml = "";
    images.forEach((img, idx) => {
      slidesHtml += `
        <div class="carousel-slide" data-slide-index="${idx}">
          <img src="${getImageUrl(img.file_id)}" alt="${prod.name} - ${idx + 1}" loading="lazy" />
        </div>
      `;
      dotsHtml += `
        <div class="carousel-dot ${idx === 0 ? "active" : ""}" data-dot-index="${idx}"></div>
      `;
    });

    elModalGallery.innerHTML = `
      <div class="carousel-track" id="modal-carousel-track">
        ${slidesHtml}
      </div>
      <button class="carousel-btn carousel-prev" id="carousel-btn-prev" aria-label="Oldingi rasm">‹</button>
      <button class="carousel-btn carousel-next" id="carousel-btn-next" aria-label="Keyingi rasm">›</button>
      <div class="carousel-counter" id="carousel-counter">1/${images.length}</div>
      <div class="carousel-dots" id="carousel-dots">
        ${dotsHtml}
      </div>
    `;

    const track = document.getElementById("modal-carousel-track");
    const prevBtn = document.getElementById("carousel-btn-prev");
    const nextBtn = document.getElementById("carousel-btn-next");
    const counter = document.getElementById("carousel-counter");
    const dots = elModalGallery.querySelectorAll(".carousel-dot");

    let currentIndex = 0;

    const updateCarouselUI = (idx) => {
      currentIndex = Math.max(0, Math.min(idx, images.length - 1));
      if (counter) counter.textContent = `${currentIndex + 1}/${images.length}`;
      dots.forEach((dot, dIdx) => {
        dot.classList.toggle("active", dIdx === currentIndex);
      });
    };

    let scrollTimeout = null;
    track.onscroll = () => {
      clearTimeout(scrollTimeout);
      scrollTimeout = setTimeout(() => {
        const slideWidth = track.clientWidth || 1;
        const index = Math.round(track.scrollLeft / slideWidth);
        updateCarouselUI(index);
      }, 40);
    };

    prevBtn.onclick = (e) => {
      e.stopPropagation();
      const newIdx = (currentIndex - 1 + images.length) % images.length;
      track.scrollTo({ left: newIdx * track.clientWidth, behavior: "smooth" });
      updateCarouselUI(newIdx);
      triggerHaptic("light");
    };

    nextBtn.onclick = (e) => {
      e.stopPropagation();
      const newIdx = (currentIndex + 1) % images.length;
      track.scrollTo({ left: newIdx * track.clientWidth, behavior: "smooth" });
      updateCarouselUI(newIdx);
      triggerHaptic("light");
    };

    dots.forEach((dot) => {
      dot.onclick = (e) => {
        e.stopPropagation();
        const targetIdx = Number(dot.dataset.dotIndex);
        track.scrollTo({ left: targetIdx * track.clientWidth, behavior: "smooth" });
        updateCarouselUI(targetIdx);
        triggerHaptic("light");
      };
    });
  } else {
    // Single Image or Placeholder
    const firstImage = images.length > 0 ? images[0].file_id : null;
    elModalGallery.innerHTML = `
      <img src="${getImageUrl(firstImage)}" class="modal-img" alt="${prod.name}" />
    `;
  }

  elModalTitle.textContent = prod.name;

  if (prod.old_price && prod.old_price > prod.price) {
    const discountPct = Math.round((1 - prod.price / prod.old_price) * 100);
    elModalPrice.innerHTML = `${cart.formatPrice(prod.price)} <span class="modal-old-price">${cart.formatPrice(prod.old_price)}</span> <span class="badge-discount" style="position:static; margin-left:8px; vertical-align:middle;">-${discountPct}%</span>`;
  } else {
    elModalPrice.textContent = cart.formatPrice(prod.price);
  }

  const isOutOfStock = prod.stock_quantity !== undefined && prod.stock_quantity <= 0;
  const isLowStock = prod.stock_quantity !== undefined && prod.stock_quantity > 0 && prod.stock_quantity <= 5;
  const u = prod.unit || "dona";

  let stockNotice = "";
  if (isOutOfStock) {
    stockNotice = `<div class="modal-stock-alert out">⚠️ Ushbu mahsulot hozirda sotuvda tugagan</div>`;
    elModalAddBtn.textContent = "Mavjud emas";
    elModalAddBtn.disabled = true;
    elModalAddBtn.classList.add("btn-disabled");
  } else if (isLowStock) {
    stockNotice = `<div class="modal-stock-alert low">⚠️ Omborda kam qoldi: faqat ${prod.stock_quantity} ${u} mavjud</div>`;
    elModalAddBtn.textContent = "🛒 Savatga qo'shish";
    elModalAddBtn.disabled = false;
    elModalAddBtn.classList.remove("btn-disabled");
  } else {
    elModalAddBtn.textContent = "🛒 Savatga qo'shish";
    elModalAddBtn.disabled = false;
    elModalAddBtn.classList.remove("btn-disabled");
  }

  elModalDesc.innerHTML = `${stockNotice}<div>${escapeHtml(prod.description || "Ushbu mahsulot uchun batafsil tavsif kiritilmagan.")}</div>`;
  elModalAddBtn.classList.remove("added");

  elProductModal.classList.add("active");
  _lastModalOpener = document.activeElement;
  if (elModalCloseBtn) setTimeout(() => elModalCloseBtn.focus(), 50);
  if (tg) tg.BackButton.show();
}

function closeProductModal() {
  elProductModal.classList.remove("active");
  activeProductModal = null;
  if (_lastModalOpener && typeof _lastModalOpener.focus === "function") {
    _lastModalOpener.focus();
  }
  _lastModalOpener = null;
  if (tg && currentView === "catalog") {
    tg.BackButton.hide();
  }
}

elProductModal.onclick = (e) => {
  if (e.target === elProductModal) closeProductModal();
};

const elModalCloseBtn = document.getElementById("modal-close-btn");
if (elModalCloseBtn) {
  elModalCloseBtn.onclick = closeProductModal;
}

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && elProductModal.classList.contains("active")) {
    closeProductModal();
  }
});

elModalAddBtn.onclick = () => {
  if (activeProductModal) {
    const prod = activeProductModal;
    elModalAddBtn.textContent = "✓ Savatga qo'shildi!";
    elModalAddBtn.classList.add("added");
    elModalAddBtn.disabled = true;

    showToast(`${prod.name} savatga qo'shildi`);
    cart.add(prod.id, 1, prod);
    updateCardActionUI(prod.id);

    setTimeout(() => {
      closeProductModal();
    }, 400);
  }
};

// ─── 5. Cart Rendering ──────────────────────────────────────────────────────
function renderCart() {
  if (!cart.items.length) {
    elCartItemsList.innerHTML = `
      <div class="empty-state">
        <div class="empty-icon">🛒</div>
        <div style="font-weight: 700; font-size: 16px; margin-bottom: 6px;">Savatingiz hozircha bo'sh</div>
        <div style="font-size: 13px; color: var(--text-secondary); margin-bottom: 16px;">
          Do'konimizdan mahsulotlarni tanlab savatga qo'shing
        </div>
        <button class="btn-primary" style="margin-top: 12px; max-width: 200px; margin-left: auto; margin-right: auto;" id="btn-back-to-catalog">
          Katalogga o'tish
        </button>
      </div>
    `;
    const btn = document.getElementById("btn-back-to-catalog");
    if (btn) btn.onclick = () => switchView("catalog");
    elCartTotalPrice.textContent = cart.formatPrice(0);
    document.getElementById("cart-summary-box").style.display = "none";
    if (tg) tg.MainButton.hide();
    return;
  }

  document.getElementById("cart-summary-box").style.display = "block";
  elCartItemsList.innerHTML = "";

  for (const item of cart.items) {
    const prod = item.product;
    if (!prod) continue;
    const firstImg = prod.images && prod.images.length > 0 ? prod.images[0].file_id : null;

    const row = document.createElement("div");
    row.className = "cart-item";
    row.dataset.cartProdid = item.product_id;
    row.innerHTML = `
      <img src="${escapeHtml(getImageUrl(firstImg))}" class="cart-item-img" alt="${escapeHtml(prod.name)}">
      <div class="cart-item-info">
        <div class="cart-item-title">${escapeHtml(prod.name)}</div>
        <div class="cart-item-price">${cart.formatPrice(prod.price)}</div>
      </div>
      <div class="qty-counter">
        <button class="qty-btn cart-dec" data-prodid="${item.product_id}">−</button>
        <span class="qty-val" data-qtyval-prodid="${item.product_id}">${item.quantity}</span>
        <button class="qty-btn cart-inc" data-prodid="${item.product_id}">+</button>
      </div>
    `;
    elCartItemsList.appendChild(row);
  }

  elCartTotalPrice.textContent = cart.formatPrice(cart.getTotalPrice());

  // Instant in-place handlers for Cart view
  elCartItemsList.querySelectorAll(".cart-dec").forEach((btn) => {
    btn.onclick = () => {
      const pId = Number(btn.dataset.prodid);
      const currentQty = cart.getItemQuantity(pId);
      const newQty = currentQty - 1;
      triggerHaptic("light");

      if (newQty <= 0) {
        // Animate removal and remove element from DOM
        const row = document.querySelector(`.cart-item[data-cart-prodid="${pId}"]`);
        if (row) {
          row.style.transition = "opacity 0.2s ease, transform 0.2s ease";
          row.style.opacity = "0";
          row.style.transform = "translateX(20px)";
          setTimeout(() => {
            row.remove();
            if (cart.items.length === 0) {
              renderCart();
            }
          }, 200);
        }
        cart.setQuantity(pId, 0);
      } else {
        cart.setQuantity(pId, newQty);
        const valEl = document.querySelector(`[data-qtyval-prodid="${pId}"]`);
        if (valEl) valEl.textContent = newQty;
      }

      elCartTotalPrice.textContent = cart.formatPrice(cart.getTotalPrice());
    };
  });

  elCartItemsList.querySelectorAll(".cart-inc").forEach((btn) => {
    btn.onclick = () => {
      const pId = Number(btn.dataset.prodid);
      const currentQty = cart.getItemQuantity(pId);
      const newQty = currentQty + 1;
      triggerHaptic("light");

      cart.setQuantity(pId, newQty);
      const valEl = document.querySelector(`[data-qtyval-prodid="${pId}"]`);
      if (valEl) valEl.textContent = newQty;
      elCartTotalPrice.textContent = cart.formatPrice(cart.getTotalPrice());
    };
  });
}

// ─── 6. Navigation / Views Switch ───────────────────────────────────────────
function switchView(viewName) {
  currentView = viewName;
  views.forEach((v) => v.classList.remove("active"));
  const targetView = document.getElementById(`view-${viewName}`);
  if (targetView) targetView.classList.add("active");

  navBtns.forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.view === viewName);
  });

  if (viewName === "cart") {
    renderCart();
  } else if (viewName === "orders") {
    loadOrders(false);
  } else if (viewName === "catalog") {
    renderProducts();
    loadProducts(true); // Silent background sync for fresh products!
  }

  // Telegram BackButton
  if (tg) {
    if (viewName === "checkout" || viewName === "cart" || viewName === "orders") {
      tg.BackButton.show();
    } else {
      tg.BackButton.hide();
    }
  }
}

navBtns.forEach((btn) => {
  btn.onclick = () => switchView(btn.dataset.view);
});

// Checkout Button in Cart & Back to Cart Button
document.getElementById("btn-go-to-checkout").onclick = () => {
  if (!cart.items.length) return;
  updateCheckoutSummary();
  switchView("checkout");
};

const btnBackToCart = document.getElementById("btn-back-to-cart");
if (btnBackToCart) {
  btnBackToCart.onclick = () => switchView("cart");
}

function updateCheckoutSummary() {
  const elCount = document.getElementById("checkout-summary-count");
  const elTotal = document.getElementById("checkout-summary-total");
  if (elCount) elCount.textContent = `${cart.getTotalCount()} ta mahsulot`;
  if (elTotal) elTotal.textContent = cart.formatPrice(cart.getTotalPrice());
}

// ─── 7. Checkout Form & Payment Receipt Logic ──────────────────────────────
const checkoutForm = document.getElementById("checkout-form");
const paymentTypeSelect = document.getElementById("input-payment-type");
const groupReceiptUpload = document.getElementById("group-receipt-upload");
const receiptDropZone = document.getElementById("receipt-drop-zone");
const inputReceiptFile = document.getElementById("input-receipt-file");
const receiptPlaceholder = document.getElementById("receipt-placeholder");
const receiptPreviewWrap = document.getElementById("receipt-preview-wrap");
const receiptPreviewImg = document.getElementById("receipt-preview-img");
const btnRemoveReceipt = document.getElementById("btn-remove-receipt");

let currentReceiptBase64 = null;

function resetReceiptUI() {
  currentReceiptBase64 = null;
  inputReceiptFile.value = "";
  receiptPreviewImg.src = "";
  receiptPreviewWrap.style.display = "none";
  receiptPlaceholder.style.display = "block";
}

// Toggle receipt upload block when payment type changes
paymentTypeSelect.onchange = () => {
  if (paymentTypeSelect.value === "card") {
    groupReceiptUpload.style.display = "block";
  } else {
    groupReceiptUpload.style.display = "none";
    resetReceiptUI();
  }
};

// Trigger hidden file input on drop zone click
receiptDropZone.onclick = (e) => {
  if (e.target === btnRemoveReceipt || btnRemoveReceipt.contains(e.target)) {
    return;
  }
  inputReceiptFile.click();
};

btnRemoveReceipt.onclick = (e) => {
  e.stopPropagation();
  resetReceiptUI();
};

// Fast client-side image compression for receipt (keeps file < 250KB for instant upload)
function compressReceiptImage(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = (e) => {
      const img = new Image();
      img.onload = () => {
        const maxWidth = 1200;
        const maxHeight = 1200;
        let width = img.width;
        let height = img.height;

        if (width > maxWidth || height > maxHeight) {
          if (width > height) {
            height = Math.round((height * maxWidth) / width);
            width = maxWidth;
          } else {
            width = Math.round((width * maxHeight) / height);
            height = maxHeight;
          }
        }

        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext("2d");
        ctx.drawImage(img, 0, 0, width, height);
        resolve(canvas.toDataURL("image/jpeg", 0.82));
      };
      img.onerror = () => reject(new Error("Rasmni o'qib bo'lmadi"));
      img.src = e.target.result;
    };
    reader.onerror = () => reject(new Error("Faylni o'qishda xatolik"));
    reader.readAsDataURL(file);
  });
}

inputReceiptFile.onchange = async () => {
  const file = inputReceiptFile.files?.[0];
  if (!file) return;

  try {
    receiptPlaceholder.innerHTML = `<span class="spinner" style="border-color: #3b82f6; border-top-color: transparent;"></span> Rasm tayyorlanmoqda...`;
    currentReceiptBase64 = await compressReceiptImage(file);
    receiptPreviewImg.src = currentReceiptBase64;
    receiptPlaceholder.style.display = "none";
    receiptPreviewWrap.style.display = "block";
    setFieldError(receiptDropZone, errorReceipt, "");
  } catch (err) {
    alert("Chek rasmini yuklashda xatolik: " + err.message);
    resetReceiptUI();
  } finally {
    receiptPlaceholder.innerHTML = `
      <div style="font-size: 32px; margin-bottom: 4px;">🧾</div>
      <div style="font-weight: 600; font-size: 14px; color: var(--text-primary);">Chek rasmini yuklash</div>
      <div style="font-size: 12px; color: var(--text-secondary, #64748b); margin-top: 2px;">Rasmni tanlash yoki skrinshotni yuklash uchun shu yerni bosing</div>
    `;
  }
};

// Checkout Form Validation & Submission
const inputAddress = document.getElementById("input-address");
const inputPhone = document.getElementById("input-phone");
const errorAddress = document.getElementById("error-address");
const errorPhone = document.getElementById("error-phone");
const errorReceipt = document.getElementById("error-receipt");
const checkoutSubmitError = document.getElementById("checkout-submit-error");

function setFieldError(inputEl, errorEl, message) {
  if (errorEl) errorEl.textContent = message || "";
  if (inputEl) inputEl.classList.toggle("is-invalid", Boolean(message));
}

function validateAddress(showEmptyError = true) {
  const val = inputAddress.value.trim();
  if (!val) {
    if (showEmptyError) setFieldError(inputAddress, errorAddress, "Yetkazib berish manzilini kiriting.");
    return false;
  }
  if (val.length < 3) {
    setFieldError(inputAddress, errorAddress, "Manzil kamida 3 ta belgidan iborat bo'lishi kerak.");
    return false;
  }
  setFieldError(inputAddress, errorAddress, "");
  return true;
}

function validatePhone(showEmptyError = true) {
  const val = inputPhone.value.trim();
  const digitsCount = val.replace(/\D/g, "").length;
  if (!val) {
    if (showEmptyError) setFieldError(inputPhone, errorPhone, "Telefon raqamingizni kiriting.");
    return false;
  }
  if (digitsCount < 7) {
    setFieldError(inputPhone, errorPhone, "Telefon raqam kamida 7 ta raqamdan iborat bo'lishi kerak.");
    return false;
  }
  setFieldError(inputPhone, errorPhone, "");
  return true;
}

function validateReceipt() {
  if (paymentTypeSelect.value === "card" && !currentReceiptBase64) {
    setFieldError(receiptDropZone, errorReceipt, "Karta orqali to'lov uchun chek rasmini yuklang.");
    return false;
  }
  setFieldError(receiptDropZone, errorReceipt, "");
  return true;
}

// Validate on blur only if user entered something (no premature validation)
inputAddress.addEventListener("blur", () => {
  if (inputAddress.value.trim() !== "") validateAddress(false);
});
inputAddress.addEventListener("input", () => {
  if (errorAddress.textContent) validateAddress(false);
});

inputPhone.addEventListener("blur", () => {
  if (inputPhone.value.trim() !== "") validatePhone(false);
});
inputPhone.addEventListener("input", () => {
  if (errorPhone.textContent) validatePhone(false);
});

checkoutForm.onsubmit = async (e) => {
  e.preventDefault();
  if (checkoutSubmitError) {
    checkoutSubmitError.style.display = "none";
    checkoutSubmitError.textContent = "";
  }

  const okAddress = validateAddress(true);
  const okPhone = validatePhone(true);
  const okReceipt = validateReceipt();

  if (!okAddress || !okPhone || !okReceipt) {
    triggerHaptic("error");
    if (!okAddress) inputAddress.focus();
    else if (!okPhone) inputPhone.focus();
    else if (!okReceipt) receiptDropZone.focus();
    return;
  }

  const address = inputAddress.value.trim();
  const phone = inputPhone.value.trim();
  const paymentType = paymentTypeSelect.value;
  const notes = document.getElementById("input-notes").value.trim();

  const submitBtn = document.getElementById("btn-submit-order");
  submitBtn.disabled = true;
  submitBtn.innerHTML = `<span class="spinner"></span> Buyurtma berilmoqda...`;

  try {
    await api.createOrder({
      address,
      phone,
      payment_type: paymentType,
      notes: notes || null,
      receipt_image: paymentType === "card" ? currentReceiptBase64 : null,
    });

    await cart.load();
    _ordersCache = null;
    showToast("Buyurtmangiz qabul qilindi!", "🎉");
    checkoutForm.reset();
    setFieldError(inputAddress, errorAddress, "");
    setFieldError(inputPhone, errorPhone, "");
    setFieldError(receiptDropZone, errorReceipt, "");
    resetReceiptUI();
    groupReceiptUpload.style.display = "none";
    switchView("orders");
  } catch (err) {
    triggerHaptic("error");
    // Preserve all entered form values on failure
    if (checkoutSubmitError) {
      checkoutSubmitError.textContent = "Xatolik yuz berdi: " + err.message;
      checkoutSubmitError.style.display = "block";
    } else {
      alert("Xatolik yuz berdi: " + err.message);
    }
  } finally {
    submitBtn.disabled = false;
    submitBtn.textContent = "Buyurtmani tasdiqlash";
  }
};

// ─── 8. Orders History with Smart Cache (60s TTL) ───────────────────────────
function renderOrdersFromData(orders) {
  if (!orders.length) {
    elOrdersList.innerHTML = `
      <div class="empty-state">
        <div class="empty-icon">📦</div>
        <div style="font-weight: 700; font-size: 16px; margin-bottom: 6px;">Buyurtmalar tarixi bo'sh</div>
        <div style="font-size: 13px; color: var(--text-secondary);">
          Hali hech qanday buyurtma bermagansiz
        </div>
      </div>
    `;
    return;
  }

  elOrdersList.innerHTML = "";
  for (const ord of orders) {
    const card = document.createElement("div");
    card.className = "order-card";
    card.dataset.orderId = ord.id;

    const badgeClass = `badge-${ord.status}`;
    const statusLabelMap = {
      pending: "⏳ Kutilmoqda",
      confirmed: "✅ Tasdiqlandi",
      preparing: "👨‍🍳 Tayyorlanmoqda",
      delivering: "🛵 Yetkazilmoqda",
      completed: "🎉 Yakunlandi",
      cancelled: "❌ Bekor qilindi",
    };
    const statusText = statusLabelMap[ord.status] || ord.status;

    let itemsHtml = "";
    for (const itm of ord.items) {
      const imgUrl = getImageUrl(itm.image_file_id);
      itemsHtml += `
        <div class="order-product-row">
          <img src="${escapeHtml(imgUrl)}" class="order-product-thumb" alt="${escapeHtml(itm.product_name)}" loading="lazy" />
          <div class="order-product-meta">
            <span class="order-product-name">${escapeHtml(itm.product_name)}</span>
            <span class="order-product-sub">${itm.quantity} dona x ${cart.formatPrice(itm.price_at_order_time)}</span>
          </div>
        </div>
      `;
    }

    const dateStr = new Date(ord.created_at).toLocaleDateString("uz-UZ", {
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });

    let deleteBtnHtml = "";
    if (ord.status === "completed" || ord.status === "cancelled") {
      deleteBtnHtml = `
        <button class="btn-order-delete" onclick="deleteUserOrder(${ord.id})" title="Tarixdan o'chirish">
          🗑 O'chirish
        </button>
      `;
    }

    card.innerHTML = `
      <div class="order-header">
        <span class="order-id">Buyurtma #${ord.id}</span>
        <span class="order-badge ${badgeClass}">${statusText}</span>
      </div>
      <div style="font-size: 12px; color: var(--text-secondary); margin-bottom: 6px;">${dateStr}</div>
      <div class="order-items-box">${itemsHtml}</div>
      <div class="order-total-line">
        <span style="color:var(--text-secondary); font-size:13px;">Jami summa:</span>
        <span style="font-weight:800; color:var(--button-color); font-size:15px;">${cart.formatPrice(ord.total_price)}</span>
      </div>
      ${deleteBtnHtml ? `<div class="order-card-footer">${deleteBtnHtml}</div>` : ""}
    `;
    elOrdersList.appendChild(card);
  }
}

window.deleteUserOrder = async (orderId) => {
  const confirmed = await tgConfirm("Haqiqatan ham ushbu buyurtmani tarixingizdan o'chirmoqchimisiz?");
  if (!confirmed) return;
  try {
    await api.deleteOrder(orderId);
    if (_ordersCache) {
      _ordersCache = _ordersCache.filter((o) => o.id !== orderId);
      renderOrdersFromData(_ordersCache);
    }
  } catch (err) {
    triggerHaptic("error");
    tgAlert("Xatolik: " + err.message);
    loadOrders(true);
  }
};

async function loadOrders(forceRefresh = false, silent = false) {
  try {
    const now = Date.now();
    const cacheValid = _ordersCache !== null && (now - _ordersCacheTime) < ORDERS_CACHE_TTL;

    // Serve instantly from cache (no skeleton)
    if (!forceRefresh && cacheValid) {
      renderOrdersFromData(_ordersCache);
      return;
    }

    // First load or expired cache — show skeleton unless silent
    if (!silent) renderOrdersSkeleton();
    const orders = await api.getMyOrders();
    _ordersCache = orders;
    _ordersCacheTime = Date.now();
    renderOrdersFromData(orders);
  } catch (err) {
    if (!silent) {
      console.error("Orders load error:", err);
      elOrdersList.innerHTML = `<div class="empty-state">Buyurtmalarni yuklab bo'lmadi</div>`;
    }
  }
}

// ─── 9. Instant Search (Debounced client-side filtering) ───────────────────
const elSearchClearBtn = document.getElementById("search-clear-btn");
let _searchDebounceTimer = null;
elSearchInput.oninput = () => {
  if (elSearchClearBtn) {
    elSearchClearBtn.style.display = elSearchInput.value.trim() ? "flex" : "none";
  }
  clearTimeout(_searchDebounceTimer);
  _searchDebounceTimer = setTimeout(applyFilters, 150);
};
if (elSearchClearBtn) {
  elSearchClearBtn.onclick = () => {
    elSearchInput.value = "";
    elSearchClearBtn.style.display = "none";
    applyFilters();
    elSearchInput.focus();
  };
}

// ─── 10. Cart Badge Listener ────────────────────────────────────────────────
cart.subscribe((items, totalCount, totalPrice) => {
  if (totalCount > 0) {
    elCartCountBadge.textContent = totalCount;
    elCartCountBadge.style.display = "flex";
    elCartCountBadge.classList.remove("badge-pop");
    void elCartCountBadge.offsetWidth; // Force CSS reflow to trigger keyframe
    elCartCountBadge.classList.add("badge-pop");
  } else {
    elCartCountBadge.style.display = "none";
  }
});

// Telegram BackButton Handler
if (tg) {
  tg.BackButton.onClick(() => {
    if (activeProductModal) {
      closeProductModal();
    } else if (currentView === "checkout") {
      switchView("cart");
    } else {
      switchView("catalog");
    }
  });
}

// ─── 11. Deep-Link Handler (Direct Product Modal on Click) ─────────────────
function getDeepLinkProductId() {
  const parseId = (val) => {
    if (!val && val !== 0) return null;
    try {
      const clean = decodeURIComponent(String(val).trim());
      const match = clean.match(/(?:prod_?)?(\d+)/i);
      return match ? Number(match[1]) : null;
    } catch (e) {
      const match = String(val).match(/(?:prod_?)?(\d+)/i);
      return match ? Number(match[1]) : null;
    }
  };

  // 1. Telegram SDK — most reliable source on all platforms (mobile + desktop)
  if (tg) {
    // start_param is the official way: available after tg.ready() on both iOS and Android
    const sp = tg.initDataUnsafe?.start_param;
    if (sp) { const id = parseId(sp); if (id) return id; }
  }

  // 2. Hash params — Telegram encodes everything in location.hash before SDK parses it
  try {
    const rawHash = window.location.hash.replace(/^#/, "");
    if (rawHash) {
      const hashParams = new URLSearchParams(rawHash);
      const candidates = [
        hashParams.get("tgWebAppStartParam"),
        hashParams.get("startapp"),
        hashParams.get("start_param"),
        hashParams.get("product_id"),
      ];
      for (const c of candidates) {
        const id = parseId(c);
        if (id) return id;
      }
    }
  } catch (e) {}

  // 3. Query string — some fallback browsers / Telegram Desktop
  try {
    const urlParams = new URLSearchParams(window.location.search);
    const candidates = [
      urlParams.get("tgWebAppStartParam"),
      urlParams.get("startapp"),
      urlParams.get("start_param"),
      urlParams.get("product_id"),
    ];
    for (const c of candidates) {
      const id = parseId(c);
      if (id) return id;
    }
  } catch (e) {}

  return null;
}

async function checkDeepLinkProduct() {
  const targetId = getDeepLinkProductId();
  console.log("[DeepLink] Product ID:", targetId);
  if (!targetId) return;

  // Find in already-loaded catalog first (free, 0ms)
  let prod = allProducts.find((p) => Number(p.id) === Number(targetId));

  // Fallback: fetch directly from API (no auth required for products)
  if (!prod) {
    try {
      prod = await fetch(`/api/products/${targetId}`).then(r => r.ok ? r.json() : null);
    } catch (e) {
      console.warn("[DeepLink] Fetch failed:", e);
    }
  }

  if (prod) {
    switchView("catalog");
    // Small delay ensures DOM is fully rendered before modal opens
    setTimeout(() => openProductModal(prod), 80);
  }
}

// ─── Initial Boot ───────────────────────────────────────────────────────────
async function checkAdminStatus() {
  if (tg && tg.initData) {
    try {
      const me = await api.getMe();
      if (me && me.is_admin === true) {
        const adminBtn = document.getElementById("header-admin-action");
        if (adminBtn) adminBtn.style.display = "block";
      }
    } catch (err) {
      console.log("Foydalanuvchi ma'lumoti:", err.message);
    }
  }
}

async function startApp() {
  // Parallel loading for maximum speed — store settings, categories, cart, products, admin status all at once!
  await Promise.all([
    initStore(),
    loadCategories(),
    cart.load(),
    loadProducts(),
    checkAdminStatus(),
  ]);

  // Deep-link auto-open if specific product was requested
  await checkDeepLinkProduct();
}

startApp();

// ─── 12. Real-time Background Auto-Sync ────────────────────────────────────
setInterval(() => {
  if (document.hidden) return;
  if (currentView === "catalog") {
    loadProducts(true);
  } else if (currentView === "orders") {
    loadOrders(true, true);
  }
}, 12000);

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") {
    if (currentView === "catalog") loadProducts(true);
    else if (currentView === "orders") loadOrders(true, true);
  }
});

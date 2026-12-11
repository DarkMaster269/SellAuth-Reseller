const decodeHtmlEntities = s => s.replace(/&#(\d+);/g,(_,d)=>String.fromCharCode(d)).replace(/&quot;|&apos;|&amp;|&lt;|&gt;/g, m=>({ "&quot;":"\"","&apos;":"'","&amp;":"&","&lt;":"<","&gt;":">" }[m]));
const saT = (key, fallback) => (window.saI18n && typeof window.saI18n[key] === 'string' && window.saI18n[key]) || fallback;

document.addEventListener('alpine:init', () => {
  Alpine.data('app', () => ({
    appScheme: {
      mode: 'dark',
      explicit: false,

      init() {
        let stored = null;
        try { stored = localStorage.getItem('scheme'); } catch (e) {}
        this.explicit = stored === 'light' || stored === 'dark';
        this.mode = document.documentElement.getAttribute('data-scheme') || 'dark';

        window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', (e) => {
          if (!this.explicit && (window.themeConfig?.schemeDefault || 'system') === 'system') {
            this.apply(e.matches ? 'dark' : 'light', false);
          }
        });
      },

      apply(mode, persist = true) {
        this.mode = mode;
        document.documentElement.setAttribute('data-scheme', mode);
        const tc = document.querySelector('meta[data-sa-tc]');
        if (tc) tc.setAttribute('content', tc.getAttribute(`data-sa-tc-${mode}`));
        if (persist) {
          this.explicit = true;
          try { localStorage.setItem('scheme', mode); } catch (e) {}
        }
      },

      toggle() {
        this.apply(this.mode === 'dark' ? 'light' : 'dark');
      },

      get isDark() {
        return this.mode === 'dark';
      },
    },

    appCurrency: {
      ratesUsd: window.currencyRatesUsd || {},
      currency: window.defaultCurrency || 'usd',

      convert(price, fromCurrency, toCurrency = this.currency) {
        const fromRate = this.ratesUsd[fromCurrency.toLowerCase()];
        const toRate = this.ratesUsd[toCurrency.toLowerCase()];

        if (fromCurrency === toCurrency) {
          return price;
        }
        
        if (!fromRate || !toRate) {
          console.error('Invalid currency conversion', { fromCurrency, toCurrency, rates: this.ratesUsd });
          return price;
        }

        return (price / fromRate) * toRate;
      },
      
      format(price, fromCurrency, locale = 'en-US') {
        const toCurrency = this.currency || fromCurrency;
        const convertedPrice = this.convert(price, fromCurrency, toCurrency);

        return new Intl.NumberFormat(locale, {
          style: 'currency',
          currency: toCurrency,
          currencyDisplay: 'symbol',
        }).format(convertedPrice);
      },

      set(code) {
        code = String(code).toLowerCase();

        if (!this.ratesUsd[code]) {
          console.error('Invalid currency', code, this.ratesUsd);
          return;
        }

        this.currency = code;
        localStorage.setItem('currency', code);
      },

      init() {
        const storedDefault = localStorage.getItem('defaultCurrency');
        if (storedDefault && storedDefault !== window.defaultCurrency) {
          localStorage.removeItem('currency');
        }
        localStorage.setItem('defaultCurrency', window.defaultCurrency);

        const storedCurrency = localStorage.getItem('currency')?.toLowerCase();

        if (storedCurrency && this.ratesUsd[storedCurrency]) {
          this.currency = storedCurrency;
        } else if (storedCurrency) {
          console.error('Invalid currency in local storage', storedCurrency, this.ratesUsd);
        }
      },
    },

    appCart: {
      items: [],
      
      updateLocalStorage: function () {
        localStorage.setItem('cart', JSON.stringify(this.items));
      },
      
      set: function (items) {
        this.items = items;
        this.updateLocalStorage();
      },
      
      add: function (productId, variantId, quantity, parentVariantId = null) {
        const item = this.items.find((item) => item.variantId === variantId && (!item.parentVariantId || item.parentVariantId === parentVariantId));

        if (item) {
          item.quantity += quantity;
        } else {
          this.items.push({ productId, variantId, quantity, parentVariantId });
        }

        this.updateLocalStorage();
      },
      
      remove: function (variantId, parentVariantId = null) {
        this.items = this.items.filter((item) => item.variantId !== variantId || (item.parentVariantId && item.parentVariantId !== parentVariantId));
        this.updateLocalStorage();
      },
      
      editQuantity: function (variantId, quantity) {
        const item = this.items.find((item) => item.variantId === variantId);
        item.quantity = quantity;
        this.updateLocalStorage();
      },

      isInCart: function (variantId, parentVariantId = null) {
        return this.items.some((item) => item.variantId === variantId && (!item.parentVariantId || item.parentVariantId === parentVariantId));
      },
      
      get countWithQuantities() {
        return this.items.reduce((acc, item) => {
          if (!item.parentVariantId) {
            return acc + item.quantity;
          }

          return acc;
        }, 0);
      },
      
      init: function () {
        if (localStorage.getItem('cart')) {
          try {
            this.items = JSON.parse(localStorage.getItem('cart'));
            if (!Array.isArray(this.items)) {
              this.items = [];
            }
          } catch (error) {
            console.error('Error parsing cart from local storage', error);
            this.items = [];
          }
        }
      }
    },

    // Hydrated cart view shared by the cart panel (drawer/modal/sheet) and the cart page.
    appCartUi: {
      isOpen: false,
      loading: false,
      submitting: false,
      error: null,
      messages: [],
      fullCart: [],
      quantityDeals: [],
      bundleOffers: [],

      get mode() {
        return window.themeConfig?.cartMode || 'drawer-right';
      },

      open() {
        if (this.mode === 'page') {
          window.location.href = '/cart';
          return;
        }

        this.isOpen = true;
        document.body.style.overflow = 'hidden';
        this.hydrate();
      },

      close() {
        this.isOpen = false;
        document.body.style.removeProperty('overflow');
      },

      async hydrate() {
        const root = window.alpineApp;

        if (!root.appCart.items.length) {
          this.fullCart = [];
          this.messages = [];
          this.quantityDeals = [];
          this.bundleOffers = [];
          return;
        }

        this.loading = this.fullCart.length === 0;
        this.error = null;

        try {
          const url = new URL(`${window.apiBaseUrl}/v1/cart`);
          url.searchParams.append('shopId', String(window.shopId));
          url.searchParams.append('cart', JSON.stringify(root.appCart.items));
          url.searchParams.append('unlocks', JSON.stringify(root.appUnlocks.tokens()));

          const response = await fetch(url, {
            method: 'GET',
            headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
          });
          const responseData = await response.json();

          if (!response.ok || responseData.success === false) {
            this.error = responseData?.message || saT('cart_load_failed', 'Could not load your cart.');
            return;
          }

          this.fullCart = Array.isArray(responseData.fullCart) ? responseData.fullCart : [];
          this.messages = responseData.messages || [];
          this.quantityDeals = responseData.quantity_deals || [];
          this.bundleOffers = responseData.bundle_offers || [];

          if (responseData.cart) {
            root.appCart.set(responseData.cart);
          }
        } catch (error) {
          console.error(error);
          this.error = saT('cart_load_failed', 'Could not load your cart.');
        } finally {
          this.loading = false;
        }
      },

      removeItem(index) {
        const root = window.alpineApp;
        const item = this.fullCart[index];
        if (!item) return;

        const variantId = item.variantId ?? item.variant.id;

        if (item.addons) {
          item.addons.forEach((addon) => {
            root.appCart.remove(addon.variantId ?? addon.variant.id, variantId);
          });
        }

        root.appCart.remove(variantId, item.parentVariantId || null);
        this.fullCart.splice(index, 1);
      },

      getQuantityStep(item) {
        return Math.max(1, Number(item.variant.quantity_step) || 1);
      },

      changeQuantity(index, quantity) {
        const root = window.alpineApp;
        const item = this.fullCart[index];
        if (!item) return;

        const step = this.getQuantityStep(item);
        const min = Math.ceil((item.variant.quantity_min || 1) / step) * step;
        const max = Math.min(item.variant.quantity_max || 100000, 100000);
        const stockMax = item.product.hide_stock_count || item.variant.stock === -1
          ? max
          : Math.min(max, item.variant.stock);
        const stepMax = Math.floor(stockMax / step) * step;
        const newQuantity = Math.min(Math.max(min, Math.ceil(quantity / step) * step), stepMax);

        this.fullCart[index].quantity = newQuantity;
        root.appCart.editQuantity(item.variantId ?? item.variant.id, newQuantity);
      },

      clear() {
        window.alpineApp.appCart.set([]);
        this.fullCart = [];
        this.messages = [];
        this.quantityDeals = [];
        this.bundleOffers = [];
      },

      getVolumeQuantity(item) {
        if (!item.product?.volume_discounts_combined) return item.quantity;
        const productId = item.productId ?? item.product.id;
        return this.fullCart.reduce((sum, line) => ((line.productId ?? line.product.id) === productId ? sum + line.quantity : sum), 0);
      },

      // Highest volume-discount tier the item's quantity qualifies for (or null).
      getAppliedVolumeDiscount(item) {
        if (!item.variant.volume_discounts) return null;
        const quantity = this.getVolumeQuantity(item);
        const tiers = [...item.variant.volume_discounts].sort((a, b) => b.quantity - a.quantity);
        for (const tier of tiers) {
          if (quantity >= parseInt(tier.quantity)) return tier;
        }
        return null;
      },

      getItemUnitPrice(item) {
        const discount = this.getAppliedVolumeDiscount(item);
        if (discount) {
          return item.variant.price * (1 - parseFloat(discount.percentage) / 100);
        }
        return item.variant.price;
      },

      getItemBaseTotal(item) {
        const addons = item.addons ? item.addons.reduce((sum, addon) => sum + addon.variant.price, 0) : 0;
        return item.quantity * item.variant.price + addons;
      },

      getItemTotal(item) {
        const addons = item.addons ? item.addons.reduce((sum, addon) => sum + addon.variant.price, 0) : 0;
        return item.quantity * this.getItemUnitPrice(item) + addons;
      },

      getQuantityDealDiscount(deal) {
        const bundleSize = deal.buy_quantity + deal.discounted_quantity;
        let totalQty;
        if (deal.variant_id !== null) {
          const item = this.fullCart.find((i) => (i.variantId ?? i.variant.id) === deal.variant_id);
          totalQty = item ? item.quantity : 0;
        } else {
          totalQty = this.fullCart.reduce((s, i) => s + i.quantity, 0);
        }
        let applications = Math.floor(totalQty / bundleSize);
        if (deal.max_uses_per_cart) applications = Math.min(applications, deal.max_uses_per_cart);
        if (applications === 0) return 0;

        let unitPrice;
        if (deal.variant_id !== null) {
          const item = this.fullCart.find((i) => (i.variantId ?? i.variant.id) === deal.variant_id);
          unitPrice = item ? this.getItemUnitPrice(item) : 0;
        } else {
          const prices = this.fullCart.map((i) => this.getItemUnitPrice(i)).sort((a, b) => a - b);
          unitPrice = prices[0] || 0;
        }
        return applications * deal.discounted_quantity * unitPrice * (deal.percentage / 100);
      },

      getBundleDiscount(offer) {
        if (!offer.active || offer.applications === 0) return 0;
        if (offer.type === 'percentage') {
          let bundleItemsTotal = 0;
          for (const bundleItem of offer.items) {
            const cartItem = bundleItem.type === 'variant'
              ? this.fullCart.find((i) => (i.variantId ?? i.variant.id) === bundleItem.id)
              : this.fullCart.find((i) => (i.productId ?? i.product.id) === bundleItem.id);
            if (cartItem) {
              bundleItemsTotal += this.getItemUnitPrice(cartItem) * (bundleItem.quantity || 1);
            }
          }
          return offer.applications * bundleItemsTotal * (offer.discount / 100);
        }
        return offer.applications * offer.discount;
      },

      get discountTotal() {
        const deals = this.quantityDeals.reduce((s, d) => s + this.getQuantityDealDiscount(d), 0);
        const bundles = this.bundleOffers.reduce((s, o) => s + this.getBundleDiscount(o), 0);
        return deals + bundles;
      },

      get subtotal() {
        return this.fullCart.reduce((acc, item) => acc + this.getItemTotal(item), 0);
      },

      get total() {
        return Math.max(0, this.subtotal - this.discountTotal);
      },

      get currency() {
        return this.fullCart.length > 0 ? this.fullCart[0].product.currency : window.defaultCurrency || 'USD';
      },

      get count() {
        if (this.fullCart.length > 0) {
          return this.fullCart.reduce((acc, item) => acc + item.quantity, 0);
        }
        return window.alpineApp ? window.alpineApp.appCart.countWithQuantities : 0;
      },

      async checkout(captcha = null) {
        if (this.submitting || this.fullCart.length === 0) return;

        this.submitting = true;
        this.error = null;

        const formData = {
          cart: window.alpineApp.appCart.items,
          currency: window.alpineApp.appCurrency.currency,
          shopId: String(window.shopId),
          source: 'storefront',
          attribution: window.getAttribution?.() ?? undefined,
          unlocks: window.alpineApp.appUnlocks.tokens(),
        };

        if (window.shopCustomer?.email) {
          formData.email = window.shopCustomer.email;
        }

        if (window.solveAltcha) {
          try {
            formData.altcha = await window.solveAltcha();
          } catch (error) {
            console.error(error);
            this.error = saT('unexpected_error', 'Unexpected error. Please try again.');
            this.submitting = false;
            return;
          }
        } else if (captcha?.recaptchaToken) {
          formData.recaptchaToken = captcha.recaptchaToken;
        }

        try {
          const response = await fetch(`${window.apiBaseUrl}/v1/checkout`, {
            method: 'POST',
            headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
            body: JSON.stringify(formData),
          });
          const responseData = await response.json();

          if (responseData.url) {
            localStorage.setItem('cart', JSON.stringify([]));
            window.location.href = responseData.url;
            return;
          }


          this.error = responseData?.message || saT('checkout_failed', 'Checkout failed. Please try again.');
        } catch (error) {
          console.error(error);
          this.error = saT('unexpected_error', 'Unexpected error. Please try again.');
        } finally {
          this.submitting = false;
        }
      },

      onAdded(detail) {
        const behavior = window.themeConfig?.addToCartBehavior || 'open-cart';

        if (behavior === 'open-cart' && this.mode !== 'page') {
          this.open();
        } else if (behavior === 'toast' || (behavior === 'open-cart' && this.mode === 'page')) {
          window.alpineApp.appToasts.push(detail?.message || saT('added_to_cart', 'Added to cart'));
        }
      },
    },

    appToasts: {
      items: [],
      nextId: 1,

      push(message, type = 'success', timeout = 3500) {
        const id = this.nextId++;
        this.items.push({ id, message, type });
        setTimeout(() => this.dismiss(id), timeout);
      },

      dismiss(id) {
        this.items = this.items.filter((toast) => toast.id !== id);
      },
    },

    appCustomer: {
      modalIsOpen: false,
      modalStep: 1,
      modalEmail: '',
      modalOtpDigits: Array(6).fill(''),
      modalEmailError: '',
      modalOtpError: '',
      modalLoading: false,
      afterLoginPath: '/customer/dashboard',
      modalUsePassword: false,
      modalPassword: '',
      modalResetPassword: false,
      modalNewPassword: '',
      modalTfaCode: '',
      modalTfaError: '',
      modalDiscordCode: null,
      discordError: '',
      discordPopup: null,
      discordPoll: null,
      discordListening: false,
      modalGoogleCode: null,
      googleError: '',
      googlePopup: null,
      googlePoll: null,
      googleListening: false,
      
      modalOpen() {
        this.modalIsOpen = true;
        this.modalStep = 1;
        document.body.style.overflow = 'hidden';

        window.alpineApp.$nextTick(() => {
          window.alpineApp.$refs['appCustomer.modalEmailInput'].focus();
        });
      },
  
      modalClose() {
        this.modalIsOpen = false;

        clearInterval(this.discordPoll);
        this.discordPoll = null;
        this.discordPopup = null;
        clearInterval(this.googlePoll);
        this.googlePoll = null;
        this.googlePopup = null;

        setTimeout(() => {
          this.modalEmail = '';
          this.otp = '';
          this.modalStep = 1;
          this.modalEmailError = '';
          this.modalOtpError = '';
          this.modalUsePassword = false;
          this.modalPassword = '';
          this.modalResetPassword = false;
          this.modalNewPassword = '';
          this.modalTfaCode = '';
          this.modalTfaError = '';
          this.modalDiscordCode = null;
          this.discordError = '';
          this.modalGoogleCode = null;
          this.googleError = '';
        }, 300); // Transition

        document.body.style.overflow = 'auto';
      },

      // Password login skips the captcha/OTP request entirely.
      modalUsePasswordLogin() {
        if (!this.modalEmail) {
          this.modalEmailError = saT('enter_email_first', 'Enter your e-mail address first.');
          return;
        }

        this.modalEmailError = '';
        this.modalUsePassword = true;
        this.modalStep = 2;
      },

      modalUseOtpLogin() {
        this.modalUsePassword = false;
        this.modalPassword = '';
        this.modalStep = 1;
      },

      async modalForgotPassword() {
        this.modalOtpError = '';
        this.modalResetPassword = true;

        if (await this.modalRequestOtp()) {
          this.modalUsePassword = false;
          this.modalPassword = '';
          this.modalOtpDigits = Array(6).fill('');
        } else {
          this.modalResetPassword = false;
          this.modalOtpError = this.modalEmailError;
          this.modalEmailError = '';
        }
      },

      modalCancelReset() {
        this.modalResetPassword = false;
        this.modalNewPassword = '';
        this.modalOtpError = '';
        this.modalUsePassword = true;
        this.modalStep = 2;
      },

      async modalRequestOtp() {
        this.modalEmailError = '';
        this.modalOtpError = '';
        this.modalLoading = true;
  
        try {
          const altcha = window.solveAltcha ? await window.solveAltcha() : null;

          const response = await fetch(`${window.apiBaseUrl}/v1/customer-dashboard/request-otp`, {
            method: 'POST',
            headers: {
              'Accept': 'application/json',
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              email: this.modalEmail,
              shop_id: window.shopId,
              altcha,
              purpose: this.modalResetPassword ? 'password_reset' : 'login'
            })
          });
  
          const data = await response.json();
  
          if (data.success) {
            this.modalStep = 2;
            setTimeout(() => {
              window.alpineApp.$refs['appCustomer.modalOtpInputs[0]'].focus();
            }, 10);
            return true;
          } else {
            this.modalEmailError = data?.message || saT('otp_send_failed', 'Failed to send OTP. Please try again.');
          }
        } catch (error) {
          this.modalEmailError = saT('network_error', 'Network error. Please try again.');
        } finally {
          this.modalLoading = false;
        }

        return false;
      },

      modalOtpHandleInput(index) {
        const input = this.modalOtpDigits[index];
        
        if (input === '' || /^\d$/.test(input)) {
          if (input && index < this.modalOtpDigits.length - 1) {
            window.alpineApp.$refs[`appCustomer.modalOtpInputs[${index + 1}]`].focus();
          }
        } else {
          this.modalOtpDigits[index] = '';
        }
      },
  
      modalOtpHandleKeyDown(index, event) {
        if (event.key === 'Backspace' && !this.modalOtpDigits[index] && index > 0) {
          window.alpineApp.$refs[`appCustomer.modalOtpInputs[${index - 1}]`].focus();
        }
      },
  
      modalOtpHandlePaste(event) {
        event.preventDefault();
        const pastedData = event.clipboardData.getData('text');

        if (/^\d+$/.test(pastedData)) {
          const newOtp = pastedData.split('').slice(0, this.modalOtpDigits.length);
          
          newOtp.forEach((digit, index) => {
            this.modalOtpDigits[index] = digit;
          });
  
          for (let i = newOtp.length; i < this.modalOtpDigits.length; i++) {
            this.modalOtpDigits[i] = '';
          }
  
          window.alpineApp.$refs[`appCustomer.modalOtpInputs[${this.modalOtpDigits.length - 1}]`].focus();
        }
      },
  
      // Popup flow: the callback posts a one-time handoff code that loginWithDiscordCode() trades for a session.
      loginWithDiscord() {
        this.discordError = '';
        this.googleError = '';
        this.modalEmailError = '';

        const popup = window.open(
          '/discord/login-redirect?intent=login&origin=' + encodeURIComponent(window.location.origin),
          'sa_discord_login',
          'width=520,height=760'
        );

        if (!popup) {
          this.discordError = 'blocked';
          return;
        }

        this.discordListen();
        this.discordPopup = popup;
        this.modalLoading = true;

        clearInterval(this.discordPoll);
        this.discordPoll = setInterval(() => {
          if (!this.discordPopup || !this.discordPopup.closed) {
            return;
          }

          clearInterval(this.discordPoll);
          this.discordPoll = null;
          this.discordPopup = null;

          if (!this.modalDiscordCode) {
            this.modalLoading = false;
          }
        }, 500);
      },

      discordListen() {
        if (this.discordListening) {
          return;
        }

        this.discordListening = true;
        window.addEventListener('message', (event) => this.onDiscordMessage(event));
      },

      onDiscordMessage(event) {
        if (event.origin !== window.location.origin || !this.discordPopup || event.source !== this.discordPopup) {
          return;
        }

        const data = event.data;

        if (!data || data.type !== 'DISCORD_AUTH' || data.intent !== 'login') {
          return;
        }

        clearInterval(this.discordPoll);
        this.discordPoll = null;
        this.discordPopup = null;

        if (data.error || !data.code) {
          this.modalLoading = false;
          this.discordError = data.error === 'access_denied' ? '' : 'failed';
          return;
        }

        this.modalDiscordCode = data.code;
        this.loginWithDiscordCode();
      },

      async loginWithDiscordCode() {
        this.discordError = '';
        this.modalOtpError = '';
        this.modalTfaError = '';
        this.modalLoading = true;

        try {
          const formData = {
            shop_id: window.shopId,
            code: this.modalDiscordCode,
          };

          if (this.modalTfaCode) {
            formData.tfa_code = this.modalTfaCode;
          }

          try {
            const storedAffiliate = JSON.parse(localStorage.getItem('affiliate'));
            if (storedAffiliate?.code && (!storedAffiliate.expires || Date.now() <= storedAffiliate.expires)) {
              formData.affiliate = storedAffiliate.code;
            }
          } catch {}

          const response = await fetch(`${window.apiBaseUrl}/v1/customer-dashboard/login/discord`, {
            method: 'POST',
            headers: {
              'Accept': 'application/json',
              'Content-Type': 'application/json',
            },
            body: JSON.stringify(formData)
          });

          const data = await response.json();

          if (data.token) {
            Cookies.set('shop_customer_token', data.token, { expires: 30, path: '/' });
            window.location.href = this.afterLoginPath || '/customer/dashboard';
          } else if (data.requires_tfa) {
            this.modalStep = 3;
          } else if (this.modalStep === 3 && response.status === 401 && /two-factor/i.test(data?.message || '')) {
            this.modalTfaError = data.message;
          } else {
            // The handoff is gone (expired, refused or too many wrong codes): start over.
            this.modalDiscordCode = null;
            this.modalTfaCode = '';
            this.modalStep = 1;
            this.discordError = data?.message || 'failed';
          }
        } catch (error) {
          console.error(error);
          this.discordError = 'failed';
        } finally {
          this.modalLoading = false;
        }
      },

      // Popup flow: the callback posts a one-time handoff code that loginWithGoogleCode() trades for a session.
      loginWithGoogle() {
        this.googleError = '';
        this.discordError = '';
        this.modalEmailError = '';

        const popup = window.open(
          '/google/login-redirect?intent=login&origin=' + encodeURIComponent(window.location.origin),
          'sa_google_login',
          'width=520,height=760'
        );

        if (!popup) {
          this.googleError = 'blocked';
          return;
        }

        this.googleListen();
        this.googlePopup = popup;
        this.modalLoading = true;

        clearInterval(this.googlePoll);
        this.googlePoll = setInterval(() => {
          if (!this.googlePopup || !this.googlePopup.closed) {
            return;
          }

          clearInterval(this.googlePoll);
          this.googlePoll = null;
          this.googlePopup = null;

          if (!this.modalGoogleCode) {
            this.modalLoading = false;
          }
        }, 500);
      },

      googleListen() {
        if (this.googleListening) {
          return;
        }

        this.googleListening = true;
        window.addEventListener('message', (event) => this.onGoogleMessage(event));
      },

      onGoogleMessage(event) {
        if (event.origin !== window.location.origin || !this.googlePopup || event.source !== this.googlePopup) {
          return;
        }

        const data = event.data;

        if (!data || data.type !== 'GOOGLE_AUTH' || data.intent !== 'login') {
          return;
        }

        clearInterval(this.googlePoll);
        this.googlePoll = null;
        this.googlePopup = null;

        if (data.error || !data.code) {
          this.modalLoading = false;
          this.googleError = data.error === 'access_denied' ? '' : 'failed';
          return;
        }

        this.modalGoogleCode = data.code;
        this.loginWithGoogleCode();
      },

      async loginWithGoogleCode() {
        this.googleError = '';
        this.modalOtpError = '';
        this.modalTfaError = '';
        this.modalLoading = true;

        try {
          const formData = {
            shop_id: window.shopId,
            code: this.modalGoogleCode,
          };

          if (this.modalTfaCode) {
            formData.tfa_code = this.modalTfaCode;
          }

          try {
            const storedAffiliate = JSON.parse(localStorage.getItem('affiliate'));
            if (storedAffiliate?.code && (!storedAffiliate.expires || Date.now() <= storedAffiliate.expires)) {
              formData.affiliate = storedAffiliate.code;
            }
          } catch {}

          const response = await fetch(`${window.apiBaseUrl}/v1/customer-dashboard/login/google`, {
            method: 'POST',
            headers: {
              'Accept': 'application/json',
              'Content-Type': 'application/json',
            },
            body: JSON.stringify(formData)
          });

          const data = await response.json();

          if (data.token) {
            Cookies.set('shop_customer_token', data.token, { expires: 30, path: '/' });
            window.location.href = this.afterLoginPath || '/customer/dashboard';
          } else if (data.requires_tfa) {
            this.modalStep = 3;
          } else if (this.modalStep === 3 && response.status === 401 && /two-factor/i.test(data?.message || '')) {
            this.modalTfaError = data.message;
          } else {
            // The handoff is gone (expired, refused or too many wrong codes): start over.
            this.modalGoogleCode = null;
            this.modalTfaCode = '';
            this.modalStep = 1;
            this.googleError = data?.message || 'failed';
          }
        } catch (error) {
          console.error(error);
          this.googleError = 'failed';
        } finally {
          this.modalLoading = false;
        }
      },

      async modalLogin() {
        if (this.modalDiscordCode) {
          return this.loginWithDiscordCode();
        }

        if (this.modalGoogleCode) {
          return this.loginWithGoogleCode();
        }

        if (this.modalUsePassword) {
          if (!this.modalPassword) {
            this.modalOtpError = saT('enter_password', 'Enter your password.');
            return;
          }
        } else {
          const otp = this.modalOtpDigits.join('');

          if (otp.length !== 6) {
            this.modalOtpError = 'Invalid OTP.';
            return;
          }

          if (this.modalResetPassword && this.modalNewPassword.length < 8) {
            this.modalOtpError = saT('password_too_short', 'New password must be at least 8 characters.');
            return;
          }
        }

        this.modalEmailError = '';
        this.modalOtpError = '';
        this.modalTfaError = '';
        this.modalLoading = true;

        try {
          const formData = {
            email: this.modalEmail,
            shop_id: window.shopId,
          };

          if (this.modalUsePassword) {
            formData.password = this.modalPassword;
          } else {
            formData.otp = this.modalOtpDigits.join('');

            if (this.modalResetPassword) {
              formData.new_password = this.modalNewPassword;
            }
          }

          // 2FA step resubmits the same credentials with the code.
          if (this.modalTfaCode) {
            formData.tfa_code = this.modalTfaCode;
          }

          try {
            const storedAffiliate = JSON.parse(localStorage.getItem('affiliate'));
            if (storedAffiliate?.code && (!storedAffiliate.expires || Date.now() <= storedAffiliate.expires)) {
              formData.affiliate = storedAffiliate.code;
            }
          } catch {}

          const response = await fetch(`${window.apiBaseUrl}/v1/customer-dashboard/login`, {
            method: 'POST',
            headers: {
              'Accept': 'application/json',
              'Content-Type': 'application/json',
            },
            body: JSON.stringify(formData)
          });

          const data = await response.json();

          if (data.token) {
            Cookies.set('shop_customer_token', data.token, { expires: 30, path: '/' });
            window.location.href = this.afterLoginPath || '/customer/dashboard';
          } else if (data.requires_tfa) {
            this.modalStep = 3;
          } else if (this.modalStep === 3) {
            this.modalTfaError = data?.message || saT('invalid_tfa_code', 'Invalid two-factor authentication code.');
          } else {
            this.modalOtpError = data?.message || saT('invalid_credentials', 'Invalid credentials.');
          }
        } catch (error) {
          console.error(error);
          if (this.modalStep === 3) {
            this.modalTfaError = saT('invalid_credentials', 'Invalid credentials.');
          } else {
            this.modalOtpError = saT('invalid_credentials', 'Invalid credentials.');
          }
        } finally {
          this.modalLoading = false;
        }
      },

      loginOrRedirect() {
        if (window.shopCustomer) {
          window.location.href = '/customer/dashboard';
        } else {
          this.modalOpen();
        }
      },

      async logout() {
        const token = Cookies.get('shop_customer_token');

        if (!token) {
          return;
        }

        try {
          fetch(`${window.apiBaseUrl}/v1/customer-dashboard/logout`, {
            method: 'POST',
            headers: {
              'Accept': 'application/json',
              'Authorization': `Bearer ${token}`,
              'Content-Type': 'application/json',
            }
          });
        } catch (error) {
          console.error('Logout error', error);
        }

        Cookies.remove('shop_customer_token');
        window.location.href = '/';
      },

      deleteModalIsOpen: false,
      deleteModalLoading: false,

      openDeleteModal() {
        this.deleteModalIsOpen = true;
        document.body.style.overflow = 'hidden';
      },

      closeDeleteModal() {
        this.deleteModalIsOpen = false;
        document.body.style.overflow = 'auto';
      },

      loggingOutOtherSessions: false,

      async logoutOtherSessions() {
        const token = Cookies.get('shop_customer_token');

        if (!token) {
          return;
        }

        this.loggingOutOtherSessions = true;

        try {
          const response = await fetch(`${window.apiBaseUrl}/v1/customer-dashboard/logout-other-sessions`, {
            method: 'POST',
            headers: {
              'Accept': 'application/json',
              'Authorization': `Bearer ${token}`,
              'Content-Type': 'application/json',
            }
          });

          const data = await response.json();

          if (data.success) {
            window.location.reload();
          } else {
            console.error('Logout all devices error', data);
            window.alpineApp.appToasts.push(data.message || saT('logout_devices_failed', 'Failed to log out other devices. Please try again.'), 'error');
          }
        } catch (error) {
          console.error('Logout other sessions error', error);
          window.alpineApp.appToasts.push(saT('network_error', 'Network error. Please try again.'), 'error');
        } finally {
          this.loggingOutOtherSessions = false;
        }
      },

      async deleteAccount() {
        const token = Cookies.get('shop_customer_token');

        if (!token) {
          return;
        }

        this.deleteModalLoading = true;
        
        try {
          const response = await fetch(`${window.apiBaseUrl}/v1/customer-dashboard/delete-account`, {
            method: 'POST',
            headers: {
              'Accept': 'application/json',
              'Authorization': `Bearer ${token}`,
              'Content-Type': 'application/json',
            },
          });

          const data = await response.json();
          
          if (data.success) {
            Cookies.remove('shop_customer_token');
            window.location.href = '/';
          } else {
            console.error('Delete account error', data);
            window.alpineApp.appToasts.push(data.message || saT('delete_account_failed', 'Failed to delete account. Please try again.'), 'error');
          }
        } catch (error) {
          console.error('Delete account error', error);
          window.alpineApp.appToasts.push(saT('network_error', 'Network error. Please try again.'), 'error');
        } finally {
          this.deleteModalLoading = false;
          this.closeDeleteModal();
        }
      },

      init() {
        if (window.alpineApp.$refs['appCustomer.modalOtpInputs[0]']) {
          window.alpineApp.$refs['appCustomer.modalOtpInputs[0]'].addEventListener('paste', (event) => this.modalOtpHandlePaste(event));
        }

        const urlParams = new URLSearchParams(window.location.search);
        
        if (urlParams.get('login') === '1') {
          this.modalOpen();

          const back = urlParams.get('back');
          // Any single path segment: the fixed account pages plus the shop's own gated custom pages.
          if (back && /^[a-z0-9-]{1,64}$/.test(back)) {
            urlParams.delete('login');
            urlParams.delete('back');
            this.afterLoginPath = `/customer/${back}?${urlParams.toString()}`;
          }
        }

        const affiliate = urlParams.get('a') || urlParams.get('affiliate');
        if (affiliate) {
          const saveAffiliate = () => {
            const days = window.affiliateAttributionWindowDays || 30;
            localStorage.setItem('affiliate', JSON.stringify({
              code: affiliate,
              expires: Date.now() + days * 24 * 60 * 60 * 1000
            }));
          };
          if (!window.saConsent || window.saConsent.has('marketing')) {
            saveAffiliate();
          } else {
            const stop = window.saConsent.onChange(state => {
              if (state.marketing) { stop(); saveAffiliate(); }
            });
          }
        }
      }
    },

    appTickets: {
      modalIsOpen: false,
      invoiceId: '',
      subject: '',
      message: '',
      error: '',
      loading: false,
      files: [],
      MAX_FILES: 5,
      MAX_BYTES: 5 * 1024 * 1024,
      ACCEPT: ['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif'],

      addFiles(list) {
        for (const file of Array.from(list || [])) {
          if (!this.ACCEPT.includes(file.type)) {
            this.error = saT('image_type_invalid', 'Only JPG, PNG, WEBP, GIF or AVIF images are allowed.');
            continue;
          }

          if (file.size > this.MAX_BYTES) {
            this.error = `${file.name} is larger than 5 MB.`;
            continue;
          }

          if (this.files.length >= this.MAX_FILES) {
            this.error = `You can attach up to ${this.MAX_FILES} images.`;
            break;
          }

          this.files.push({ id: Date.now() + '-' + this.files.length, file, url: URL.createObjectURL(file) });
        }
      },

      removeFile(id) {
        const entry = this.files.find((f) => f.id === id);
        if (entry) {
          URL.revokeObjectURL(entry.url);
        }
        this.files = this.files.filter((f) => f.id !== id);
      },

      clearFiles() {
        this.files.forEach((f) => URL.revokeObjectURL(f.url));
        this.files = [];
      },

      modalOpen(invoiceId = '') {
        this.modalIsOpen = true;
        this.invoiceId = invoiceId;
        document.body.style.overflow = 'hidden';

        window.alpineApp.$nextTick(() => {
          window.alpineApp.$refs['appTickets.subjectInput'].focus();
        });
      },

      modalClose() {
        this.modalIsOpen = false;
        
        setTimeout(() => {
          this.invoiceId = '';
          this.subject = '';
          this.message = '';
          this.error = '';
          this.loading = false;
          this.clearFiles();
        }, 300);

        document.body.style.overflow = 'auto';
      },

      async submitTicket() {
        const token = Cookies.get('shop_customer_token');

        if (!token) {
          return;
        }

        if (!this.message.trim() && !this.files.length) {
          this.error = saT('ticket_message_empty', 'Write a message or attach an image.');
          return;
        }

        this.error = '';
        this.loading = true;

        const headers = {
          'Accept': 'application/json',
          'Authorization': `Bearer ${token}`,
        };
        let body;

        if (this.files.length) {
          body = new FormData();
          body.append('invoice_id', this.invoiceId);
          body.append('subject', this.subject);
          if (this.message.trim()) {
            body.append('content', this.message);
          }
          this.files.forEach((f) => body.append('images[]', f.file));
        } else {
          headers['Content-Type'] = 'application/json';
          body = JSON.stringify({
            invoice_id: this.invoiceId,
            subject: this.subject,
            content: this.message
          });
        }

        try {
          const response = await fetch(`${window.apiBaseUrl}/v1/customer-dashboard/tickets`, {
            method: 'POST',
            headers,
            body
          });

          const data = await response.json();

          if (data.success) {
            this.modalClose();
            window.location.href = `/customer/tickets/${data?.ticket?.id}`;
          } else {
            this.error = data?.message || saT('ticket_create_failed', 'Failed to create ticket. Please try again.');
          }
        } catch (error) {
          this.error = saT('network_error', 'Network error. Please try again.');
          console.error('Ticket creation error:', error);
        } finally {
          this.loading = false;
        }
      },

      init() {
        const urlParams = new URLSearchParams(window.location.search);
        const ticketInvoiceId = urlParams.get('ticket-invoice-id');
        if (ticketInvoiceId) {
          this.modalOpen(ticketInvoiceId);
        }
      }
    },

    appAffiliate: {
      modalEditCodeIsOpen: false,
      editCodeValue: '',
      editCodeError: '',
      editCodeLoading: false,

      payoutAmount: '',
      payoutDetails: '',
      payoutError: '',
      payoutLoading: false,

      transferAmount: '',
      transferError: '',
      transferLoading: false,

      modalPayoutIsOpen: false,

      modalPayoutOpen() {
        this.payoutError = '';
        this.modalPayoutIsOpen = true;
        document.body.style.overflow = 'hidden';
      },

      modalPayoutClose() {
        this.modalPayoutIsOpen = false;
        document.body.style.overflow = 'auto';
      },

      async authedPost(path, body) {
        const token = Cookies.get('shop_customer_token');

        if (!token) {
          return { message: saT('not_logged_in', 'Not logged in.') };
        }

        const response = await fetch(`${window.apiBaseUrl}/v1/customer-dashboard/affiliate/${path}`, {
          method: 'POST',
          headers: {
            'Accept': 'application/json',
            'Authorization': `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(body || {})
        });

        return await response.json();
      },

      async requestPayout() {
        this.payoutError = '';
        this.payoutLoading = true;

        try {
          const data = await this.authedPost('payout-request', {
            amount: parseFloat(this.payoutAmount),
            payout_details: this.payoutDetails
          });

          if (data.success) {
            window.location.reload();
          } else {
            this.payoutError = data?.message || saT('payout_request_failed', 'Failed to request the payout. Please try again.');
          }
        } catch (error) {
          this.payoutError = saT('network_error', 'Network error. Please try again.');
          console.error('Affiliate payout request error:', error);
        } finally {
          this.payoutLoading = false;
        }
      },

      async cancelPayout(payoutRequestId) {
        try {
          const data = await this.authedPost(`payout-request/${payoutRequestId}/cancel`);

          if (data.success) {
            window.location.reload();
          } else {
            this.payoutError = data?.message || saT('payout_cancel_failed', 'Failed to cancel the payout request.');
          }
        } catch (error) {
          this.payoutError = saT('network_error', 'Network error. Please try again.');
          console.error('Affiliate payout cancel error:', error);
        }
      },

      async submitTransfer() {
        this.transferError = '';
        this.transferLoading = true;

        try {
          const data = await this.authedPost('transfer', {
            amount: parseFloat(this.transferAmount)
          });

          if (data.success) {
            window.location.reload();
          } else {
            this.transferError = data?.message || saT('transfer_failed', 'Failed to transfer the balance. Please try again.');
          }
        } catch (error) {
          this.transferError = saT('network_error', 'Network error. Please try again.');
          console.error('Affiliate transfer error:', error);
        } finally {
          this.transferLoading = false;
        }
      },

      modalEditCodeOpen(initialValue = '') {
        this.editCodeValue = initialValue;
        this.modalEditCodeIsOpen = true;
        document.body.style.overflow = 'hidden';

        window.alpineApp.$nextTick(() => {
          window.alpineApp.$refs['appAffiliate.editCodeInput'].focus();
        });
      },

      modalEditCodeClose() {
        this.modalEditCodeIsOpen = false;
        
        setTimeout(() => {
          this.editCodeValue = '';
          this.error = '';
          this.loading = false;
        }, 300);

        document.body.style.overflow = 'auto';
      },

      async submitEditCode() {
        const token = Cookies.get('shop_customer_token');

        if (!token) {
          return;
        }

        this.editCodeError = '';
        this.editCodeLoading = true;

        try {
          const response = await fetch(`${window.apiBaseUrl}/v1/customer-dashboard/affiliate/edit-code`, {
            method: 'POST',
            headers: {
              'Accept': 'application/json',
              'Authorization': `Bearer ${token}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              affiliate_code: this.editCodeValue
            })
          });

          const data = await response.json();

          if (data.success) {
            this.modalClose();
            window.location.reload();
          } else {
            this.editCodeError = data?.message || saT('affiliate_code_failed', 'Failed to update affiliate code. Please try again.');
          }
        } catch (error) {
          this.editCodeError = saT('network_error', 'Network error. Please try again.');
          console.error('Affiliate code update error:', error);
        } finally {
          this.editCodeLoading = false;
        }
      }
    },

    appResellerOrder: {
      selection: null,
      messages: {},
      modalIsOpen: false,
      step: 'quote',
      quote: null,
      order: null,
      loading: false,
      paying: false,
      error: '',
      copiedItemId: null,
      balanceOverride: null,

      balance() {
        return this.balanceOverride ?? Number(window.shopCustomer?.balance ?? 0);
      },

      // Always the true amount in the given currency, never converted to the display currency.
      format(amount, currency) {
        return new Intl.NumberFormat('en-US', {
          style: 'currency',
          currency: currency || 'USD',
        }).format(Number(amount ?? 0));
      },

      async request(method, path, body) {
        const token = Cookies.get('shop_customer_token');

        if (!token) {
          throw new Error('signed_out');
        }

        // apiBaseUrl carries a trailing slash in some themes and not others.
        const baseUrl = (window.apiBaseUrl || '').replace(/\/$/, '');

        const response = await fetch(`${baseUrl}/v1/customer-dashboard/reseller/${path}`, {
          method,
          headers: {
            'Accept': 'application/json',
            'Authorization': `Bearer ${token}`,
            ...(body ? { 'Content-Type': 'application/json' } : {}),
          },
          body: body ? JSON.stringify(body) : undefined,
        });

        if (response.status === 401) {
          Cookies.remove('shop_customer_token');
          throw new Error('signed_out');
        }

        const data = await response.json().catch(() => ({}));

        if (!response.ok) {
          const error = new Error(data?.message || this.messages.error || saT('generic_error', 'Something went wrong. Please try again.'));
          error.status = response.status;
          throw error;
        }

        return data;
      },

      openModal() {
        this.modalIsOpen = true;
        document.body.style.overflow = 'hidden';
      },

      closeModal() {
        this.modalIsOpen = false;
        document.body.style.overflow = 'auto';

        setTimeout(() => {
          this.quote = null;
          this.order = null;
          this.step = 'quote';
          this.error = '';
        }, 300); // Transition
      },

      items() {
        return this.selection ? [this.selection] : [];
      },

      async buy(productId, variantId, quantity, messages) {
        if (this.loading) {
          return;
        }

        this.selection = {
          product_id: productId,
          variant_id: variantId,
          quantity: Math.max(1, Math.floor(Number(quantity) || 1)),
        };
        this.messages = messages || {};
        this.error = '';
        this.quote = null;
        this.order = null;
        this.step = 'quote';
        this.loading = true;
        this.openModal();

        try {
          this.quote = await this.request('POST', 'orders/quote', { items: this.items() });
        } catch (error) {
          if (error.message === 'signed_out') {
            window.location.reload();
            return;
          }

          this.error = error.message;
        } finally {
          this.loading = false;
        }
      },

      // The 409 path: keep the modal open, show why, and price the same items again.
      async requote(notice) {
        this.loading = true;
        this.quote = null;

        try {
          this.quote = await this.request('POST', 'orders/quote', { items: this.items() });
          this.error = notice;
        } catch (error) {
          this.error = error.message;
        } finally {
          this.loading = false;
        }
      },

      async confirm() {
        if (!this.quote || !this.quote.can_pay || this.paying) {
          return;
        }

        this.paying = true;
        this.error = '';

        try {
          this.order = await this.request('POST', `orders/${this.quote.unique_id}/pay`, {
            quoted_total_usd: this.quote.price_usd,
          });

          this.step = 'done';
          this.balanceOverride = Math.max(0, Number((this.balance() - Number(this.order.total_usd || 0)).toFixed(2)));

          if (window.shopCustomer) {
            window.shopCustomer.balance = this.balanceOverride;
          }
        } catch (error) {
          if (error.message === 'signed_out') {
            window.location.reload();
            return;
          }

          if (error.status === 409) {
            this.paying = false;
            await this.requote(error.message);
            return;
          }

          if (error.status === 402 && this.quote) {
            this.quote.can_pay = false;
          }

          this.error = error.message;
        } finally {
          this.paying = false;
        }
      },

      hasPending() {
        return !!this.order
          && (this.order.fulfillment_status === 'unfulfilled' || (this.order.items || []).some((item) => item.status !== 'completed'));
      },

      deliveredText(item) {
        return (item.delivered || []).join('\n');
      },

      async copyKeys(item) {
        try {
          await navigator.clipboard.writeText(this.deliveredText(item));
          this.copiedItemId = item.variant_id;
          setTimeout(() => { this.copiedItemId = null; }, 2000);
        } catch (error) {
          console.error('Copy failed:', error);
        }
      },

      downloadKeys(item) {
        const slug = (value) => String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'keys';
        const blob = new Blob([this.deliveredText(item) + '\n'], { type: 'text/plain' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');

        link.href = url;
        link.download = `reseller-${slug(item.product_name)}-${slug(item.variant_name)}.txt`;
        document.body.appendChild(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      },
    },

    appReseller: {
      applicationAnswer: '',
      applyError: '',
      applyLoading: false,

      apiKey: null,
      apiKeyError: '',
      apiKeyLoading: false,

      webhookSecret: '',
      ddError: '',
      ddLoading: false,
      ddRegenConfirm: false,
      ddRegenLoading: false,

      connectError: '',
      connectLoading: false,
      disconnectConfirm: false,
      disconnectLoading: false,

      apiModalIsOpen: false,
      ddModalIsOpen: false,

      openApiModal() {
        this.apiModalIsOpen = true;
        document.body.style.overflow = 'hidden';
      },

      closeApiModal() {
        this.apiModalIsOpen = false;
        document.body.style.overflow = 'auto';

        setTimeout(() => {
          this.apiKeyError = '';
        }, 300); // Transition
      },

      openDeliveryModal() {
        this.ddModalIsOpen = true;
        document.body.style.overflow = 'hidden';
      },

      closeDeliveryModal() {
        this.ddModalIsOpen = false;
        document.body.style.overflow = 'auto';

        setTimeout(() => {
          this.ddError = '';
          this.ddRegenConfirm = false;
        }, 300); // Transition
      },

      async authedPost(path, body) {
        const token = Cookies.get('shop_customer_token');

        if (!token) {
          return { message: saT('not_logged_in', 'Not logged in.') };
        }

        const response = await fetch(`${window.apiBaseUrl}/v1/customer-dashboard/reseller/${path}`, {
          method: 'POST',
          headers: {
            'Accept': 'application/json',
            'Authorization': `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(body || {})
        });

        return await response.json();
      },

      async apply() {
        this.applyError = '';
        this.applyLoading = true;

        try {
          const data = await this.authedPost('apply', {
            answer: this.applicationAnswer
          });

          if (data.success) {
            window.location.reload();
          } else {
            this.applyError = data?.message || saT('application_failed', 'Failed to submit the application. Please try again.');
          }
        } catch (error) {
          this.applyError = saT('network_error', 'Network error. Please try again.');
          console.error('Reseller apply error:', error);
        } finally {
          this.applyLoading = false;
        }
      },

      async regenerateApiKey() {
        this.apiKeyError = '';
        this.apiKeyLoading = true;

        try {
          const data = await this.authedPost('api-key');

          if (data.api_key) {
            this.apiKey = data.api_key;
          } else {
            this.apiKeyError = data?.message || saT('api_key_failed', 'Failed to generate the API key. Please try again.');
          }
        } catch (error) {
          this.apiKeyError = saT('network_error', 'Network error. Please try again.');
          console.error('Reseller API key error:', error);
        } finally {
          this.apiKeyLoading = false;
        }
      },

      async saveDynamicDelivery(enabled) {
        this.ddError = '';
        this.ddLoading = true;

        try {
          const body = { enabled: enabled };

          if (this.webhookSecret) {
            body.webhook_secret = this.webhookSecret;
          }

          const data = await this.authedPost('dynamic-delivery', body);

          if (data.success) {
            window.location.reload();
          } else {
            this.ddError = data?.message || saT('dynamic_delivery_failed', 'Failed to update dynamic delivery. Please try again.');
          }
        } catch (error) {
          this.ddError = saT('network_error', 'Network error. Please try again.');
          console.error('Reseller dynamic delivery error:', error);
        } finally {
          this.ddLoading = false;
        }
      },

      async regenerateDynamicToken() {
        this.ddError = '';
        this.ddRegenLoading = true;

        try {
          const data = await this.authedPost('dynamic-token/regenerate');

          if (data.success) {
            window.location.reload();
          } else {
            this.ddError = data?.message || saT('delivery_urls_failed', 'Failed to regenerate the delivery URLs.');
            this.ddRegenLoading = false;
          }
        } catch (error) {
          this.ddError = saT('network_error', 'Network error. Please try again.');
          console.error('Reseller dynamic token error:', error);
          this.ddRegenLoading = false;
        }
      },

      async connectStore() {
        // open synchronously so popup blockers treat it as user-initiated
        const win = window.open('', '_blank');

        this.connectError = '';
        this.connectLoading = true;

        try {
          const data = await this.authedPost('connect-token');

          if (data && data.url) {
            if (win) {
              win.location = data.url;
            } else {
              window.location = data.url;
            }
          } else {
            if (win) win.close();
            this.connectError = data?.message || saT('store_connect_failed', 'Failed to connect your store. Please try again.');
          }
        } catch (error) {
          if (win) win.close();
          this.connectError = saT('network_error', 'Network error. Please try again.');
          console.error('Reseller connect error:', error);
        } finally {
          this.connectLoading = false;
        }
      },

      async disconnectStore() {
        this.connectError = '';
        this.disconnectLoading = true;

        try {
          const data = await this.authedPost('disconnect');

          if (data.success) {
            window.location.reload();
          } else {
            this.connectError = data?.message || saT('store_disconnect_failed', 'Failed to disconnect your store.');
            this.disconnectLoading = false;
          }
        } catch (error) {
          this.connectError = saT('network_error', 'Network error. Please try again.');
          console.error('Reseller disconnect error:', error);
          this.disconnectLoading = false;
        }
      }
    },

    appSecurity: {
      password: '',
      currentPassword: '',
      tfaCodeForPassword: '',
      passwordError: '',
      passwordSuccess: '',
      passwordLoading: false,
      passwordRemoveConfirm: false,

      tfaSecret: null,
      tfaQrCode: null,
      tfaCode: '',
      tfaRecoveryCodes: null,
      tfaError: '',
      tfaLoading: false,

      passwordModalIsOpen: false,
      tfaModalIsOpen: false,

      codeMode: false,
      codeSent: false,
      code: '',
      codeError: '',
      codeLoading: false,
      codeCooldown: 0,
      codeTimer: null,

      discordModalIsOpen: false,
      discordCode: null,
      discordCurrentPassword: '',
      discordTfaCode: '',
      discordError: '',
      discordSuccess: '',
      discordLoading: false,
      discordPopup: null,
      discordPoll: null,
      discordListening: false,

      googleModalIsOpen: false,
      googleCode: null,
      googleCurrentPassword: '',
      googleTfaCode: '',
      googleError: '',
      googleSuccess: '',
      googleLoading: false,
      googlePopup: null,
      googlePoll: null,
      googleListening: false,

      profileModalIsOpen: false,
      profileUsername: '',
      profileAnonymous: false,
      profileLocked: false,
      profileError: '',
      profileLoading: false,

      openPasswordModal() {
        this.passwordModalIsOpen = true;
        document.body.style.overflow = 'hidden';
      },

      closePasswordModal() {
        this.passwordModalIsOpen = false;
        document.body.style.overflow = 'auto';

        setTimeout(() => {
          this.passwordError = '';
          this.passwordSuccess = '';
          this.passwordRemoveConfirm = false;
          this.useCurrentPassword();
        }, 300); // Transition
      },

      openTfaModal() {
        this.tfaModalIsOpen = true;
        document.body.style.overflow = 'hidden';
      },

      closeTfaModal() {
        this.tfaModalIsOpen = false;
        document.body.style.overflow = 'auto';

        setTimeout(() => {
          this.tfaError = '';
        }, 300); // Transition
      },

      openDiscordModal() {
        this.discordModalIsOpen = true;
        document.body.style.overflow = 'hidden';
      },

      closeDiscordModal() {
        this.discordModalIsOpen = false;
        document.body.style.overflow = 'auto';

        clearInterval(this.discordPoll);
        this.discordPoll = null;
        this.discordPopup = null;

        setTimeout(() => {
          this.discordError = '';
          this.discordSuccess = '';
          this.discordCurrentPassword = '';
          this.discordTfaCode = '';
          this.useCurrentPassword();
        }, 300); // Transition
      },

      openGoogleModal() {
        this.googleModalIsOpen = true;
        document.body.style.overflow = 'hidden';
      },

      closeGoogleModal() {
        this.googleModalIsOpen = false;
        document.body.style.overflow = 'auto';

        clearInterval(this.googlePoll);
        this.googlePoll = null;
        this.googlePopup = null;

        setTimeout(() => {
          this.googleError = '';
          this.googleSuccess = '';
          this.googleCurrentPassword = '';
          this.googleTfaCode = '';
          this.useCurrentPassword();
        }, 300); // Transition
      },

      openProfileModal() {
        this.profileUsername = window.shopCustomer?.username || '';
        this.profileAnonymous = !!window.shopCustomer?.anonymous_feedback;
        this.profileLocked = !!window.shopCustomer?.username_locked;
        this.profileModalIsOpen = true;
        document.body.style.overflow = 'hidden';
      },

      closeProfileModal() {
        this.profileModalIsOpen = false;
        document.body.style.overflow = 'auto';

        setTimeout(() => {
          this.profileError = '';
        }, 300); // Transition
      },

      useEmailCode() {
        this.codeMode = true;
        this.codeError = '';

        if (!this.codeSent) {
          this.sendEmailCode();
        }
      },

      useCurrentPassword() {
        this.codeMode = false;
        this.code = '';
        this.codeError = '';
      },

      async sendEmailCode() {
        this.codeError = '';
        this.codeLoading = true;

        try {
          const data = await this.authedPost('email-code');

          if (data.success) {
            this.codeSent = true;
            this.codeCooldown = 30;

            clearInterval(this.codeTimer);
            this.codeTimer = setInterval(() => {
              if (--this.codeCooldown <= 0) {
                clearInterval(this.codeTimer);
              }
            }, 1000);
          } else {
            this.codeError = data?.message || saT('code_send_failed', 'Failed to send the code. Please try again.');
          }
        } catch (error) {
          this.codeError = saT('network_error', 'Network error. Please try again.');
          console.error('Email code error:', error);
        } finally {
          this.codeLoading = false;
        }
      },

      codeUsed() {
        this.useCurrentPassword();
        this.codeSent = false;
        this.codeCooldown = 0;
        clearInterval(this.codeTimer);
      },

      guardMissing(currentPassword) {
        if (!window.shopCustomer?.has_password) {
          return '';
        }

        if (this.codeMode) {
          return /^\d{6}$/.test(this.code) ? '' : saT('enter_email_code', 'Enter the 6-digit code from your e-mail.');
        }

        return currentPassword ? '' : saT('enter_current_password', 'Enter your current password.');
      },

      guardFields(currentPassword) {
        return this.codeMode
          ? { email_code: this.code || null }
          : { current_password: currentPassword || null };
      },

      discordGuardsMissing() {
        const guardError = this.guardMissing(this.discordCurrentPassword);

        if (guardError) {
          this.discordError = guardError;
          return true;
        }

        if (window.shopCustomer?.tfa_enabled && !this.discordTfaCode) {
          this.discordError = saT('enter_tfa_code', 'Enter your two-factor authentication code.');
          return true;
        }

        return false;
      },

      // Popup flow (intent "link"): the posted handoff code is submitted with the modal's password / TFA code.
      connectDiscord() {
        this.discordError = '';

        if (this.discordGuardsMissing()) {
          return;
        }

        if (this.discordCode) {
          this.submitDiscordConnect();
          return;
        }

        const popup = window.open(
          '/discord/login-redirect?intent=link&origin=' + encodeURIComponent(window.location.origin),
          'sa_discord_link',
          'width=520,height=760'
        );

        if (!popup) {
          this.discordError = 'blocked';
          return;
        }

        this.discordListen();
        this.discordPopup = popup;
        this.discordLoading = true;

        clearInterval(this.discordPoll);
        this.discordPoll = setInterval(() => {
          if (!this.discordPopup || !this.discordPopup.closed) {
            return;
          }

          clearInterval(this.discordPoll);
          this.discordPoll = null;
          this.discordPopup = null;

          if (!this.discordCode) {
            this.discordLoading = false;
          }
        }, 500);
      },

      discordListen() {
        if (this.discordListening) {
          return;
        }

        this.discordListening = true;
        window.addEventListener('message', (event) => this.onDiscordMessage(event));
      },

      onDiscordMessage(event) {
        if (event.origin !== window.location.origin || !this.discordPopup || event.source !== this.discordPopup) {
          return;
        }

        const data = event.data;

        if (!data || data.type !== 'DISCORD_AUTH' || data.intent !== 'link') {
          return;
        }

        clearInterval(this.discordPoll);
        this.discordPoll = null;
        this.discordPopup = null;

        if (data.error || !data.code) {
          this.discordLoading = false;
          this.discordError = data.error === 'access_denied' ? '' : 'failed';
          return;
        }

        this.discordCode = data.code;
        this.submitDiscordConnect();
      },

      async submitDiscordConnect() {
        this.discordError = '';
        this.discordLoading = true;

        try {
          const data = await this.authedPost('discord/connect', {
            code: this.discordCode,
            ...this.guardFields(this.discordCurrentPassword),
            tfa_code: this.discordTfaCode || null,
          });

          if (data.success) {
            this.codeUsed();
            this.discordCode = null;
            this.discordSuccess = data.message || saT('discord_connected', 'Discord connected.');
            setTimeout(() => window.location.reload(), 1000);
          } else {
            // A guard failure keeps the handoff for a retry; anything else needs a new popup.
            if (!/password|two-factor|e-mail code/i.test(data?.message || '')) {
              this.discordCode = null;
            }

            this.discordError = data?.message || 'failed';
          }
        } catch (error) {
          console.error(error);
          this.discordError = 'failed';
        } finally {
          this.discordLoading = false;
        }
      },

      async disconnectDiscord() {
        this.discordError = '';

        if (this.discordGuardsMissing()) {
          return;
        }

        this.discordLoading = true;

        try {
          const data = await this.authedPost('discord/disconnect', {
            ...this.guardFields(this.discordCurrentPassword),
            tfa_code: this.discordTfaCode || null,
          });

          if (data.success) {
            this.codeUsed();
            this.discordSuccess = data.message || saT('discord_disconnected', 'Discord disconnected.');
            setTimeout(() => window.location.reload(), 1000);
          } else {
            this.discordError = data?.message || 'failed';
          }
        } catch (error) {
          console.error(error);
          this.discordError = 'failed';
        } finally {
          this.discordLoading = false;
        }
      },

      googleGuardsMissing() {
        const guardError = this.guardMissing(this.googleCurrentPassword);

        if (guardError) {
          this.googleError = guardError;
          return true;
        }

        if (window.shopCustomer?.tfa_enabled && !this.googleTfaCode) {
          this.googleError = saT('enter_tfa_code', 'Enter your two-factor authentication code.');
          return true;
        }

        return false;
      },

      // Popup flow (intent "link"): the posted handoff code is submitted with the modal's password / TFA code.
      connectGoogle() {
        this.googleError = '';

        if (this.googleGuardsMissing()) {
          return;
        }

        if (this.googleCode) {
          this.submitGoogleConnect();
          return;
        }

        const popup = window.open(
          '/google/login-redirect?intent=link&origin=' + encodeURIComponent(window.location.origin),
          'sa_google_link',
          'width=520,height=760'
        );

        if (!popup) {
          this.googleError = 'blocked';
          return;
        }

        this.googleListen();
        this.googlePopup = popup;
        this.googleLoading = true;

        clearInterval(this.googlePoll);
        this.googlePoll = setInterval(() => {
          if (!this.googlePopup || !this.googlePopup.closed) {
            return;
          }

          clearInterval(this.googlePoll);
          this.googlePoll = null;
          this.googlePopup = null;

          if (!this.googleCode) {
            this.googleLoading = false;
          }
        }, 500);
      },

      googleListen() {
        if (this.googleListening) {
          return;
        }

        this.googleListening = true;
        window.addEventListener('message', (event) => this.onGoogleMessage(event));
      },

      onGoogleMessage(event) {
        if (event.origin !== window.location.origin || !this.googlePopup || event.source !== this.googlePopup) {
          return;
        }

        const data = event.data;

        if (!data || data.type !== 'GOOGLE_AUTH' || data.intent !== 'link') {
          return;
        }

        clearInterval(this.googlePoll);
        this.googlePoll = null;
        this.googlePopup = null;

        if (data.error || !data.code) {
          this.googleLoading = false;
          this.googleError = data.error === 'access_denied' ? '' : 'failed';
          return;
        }

        this.googleCode = data.code;
        this.submitGoogleConnect();
      },

      async submitGoogleConnect() {
        this.googleError = '';
        this.googleLoading = true;

        try {
          const data = await this.authedPost('google/connect', {
            code: this.googleCode,
            ...this.guardFields(this.googleCurrentPassword),
            tfa_code: this.googleTfaCode || null,
          });

          if (data.success) {
            this.codeUsed();
            this.googleCode = null;
            this.googleSuccess = data.message || saT('google_connected', 'Google connected.');
            setTimeout(() => window.location.reload(), 1000);
          } else {
            // A guard failure keeps the handoff for a retry; anything else needs a new popup.
            if (!/password|two-factor|e-mail code/i.test(data?.message || '')) {
              this.googleCode = null;
            }

            this.googleError = data?.message || 'failed';
          }
        } catch (error) {
          console.error(error);
          this.googleError = 'failed';
        } finally {
          this.googleLoading = false;
        }
      },

      async disconnectGoogle() {
        this.googleError = '';

        if (this.googleGuardsMissing()) {
          return;
        }

        this.googleLoading = true;

        try {
          const data = await this.authedPost('google/disconnect', {
            ...this.guardFields(this.googleCurrentPassword),
            tfa_code: this.googleTfaCode || null,
          });

          if (data.success) {
            this.codeUsed();
            this.googleSuccess = data.message || saT('google_disconnected', 'Google disconnected.');
            setTimeout(() => window.location.reload(), 1000);
          } else {
            this.googleError = data?.message || 'failed';
          }
        } catch (error) {
          console.error(error);
          this.googleError = 'failed';
        } finally {
          this.googleLoading = false;
        }
      },

      async authedPost(path, body) {
        const token = Cookies.get('shop_customer_token');

        if (!token) {
          return { message: saT('not_logged_in', 'Not logged in.') };
        }

        const response = await fetch(`${window.apiBaseUrl}/v1/customer-dashboard/security/${path}`, {
          method: 'POST',
          headers: {
            'Accept': 'application/json',
            'Authorization': `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(body || {})
        });

        return await response.json();
      },

      async authedProfilePost(body) {
        const token = Cookies.get('shop_customer_token');

        if (!token) {
          return { message: saT('not_logged_in', 'Not logged in.') };
        }

        const response = await fetch(`${window.apiBaseUrl}/v1/customer-dashboard/profile`, {
          method: 'POST',
          headers: {
            'Accept': 'application/json',
            'Authorization': `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(body || {})
        });

        return await response.json();
      },

      async saveProfile(successMessage) {
        this.profileError = '';

        const username = this.profileUsername.trim();
        const body = { anonymous_feedback: this.profileAnonymous };

        if (!this.profileLocked && username !== (window.shopCustomer?.username || '')) {
          body.username = username || null;
        }

        this.profileLoading = true;

        try {
          const data = await this.authedProfilePost(body);

          if (data.success) {
            if (window.shopCustomer) {
              window.shopCustomer.username = data.username;
              window.shopCustomer.anonymous_feedback = data.anonymous_feedback;
              window.shopCustomer.username_locked = data.username_locked;
            }

            this.profileUsername = data.username || '';
            this.profileAnonymous = !!data.anonymous_feedback;
            this.profileLocked = !!data.username_locked;
            this.closeProfileModal();
            window.alpineApp.appToasts.push(successMessage);
          } else {
            this.profileError = data?.message || saT('save_failed', 'Failed to save. Please try again.');
          }
        } catch (error) {
          this.profileError = saT('network_error', 'Network error. Please try again.');
          console.error('Profile save error:', error);
        } finally {
          this.profileLoading = false;
        }
      },

      async savePassword() {
        this.passwordError = '';
        this.passwordSuccess = '';

        const guardError = this.guardMissing(this.currentPassword);

        if (guardError) {
          this.passwordError = guardError;
          return;
        }

        if (!this.password || this.password.length < 8) {
          this.passwordError = saT('password_too_short', 'New password must be at least 8 characters.');
          return;
        }

        this.passwordLoading = true;

        try {
          const data = await this.authedPost('password', {
            password: this.password,
            ...this.guardFields(this.currentPassword),
            tfa_code: this.tfaCodeForPassword || null,
          });

          if (data.success) {
            this.codeUsed();
            this.password = '';
            this.currentPassword = '';
            this.tfaCodeForPassword = '';
            this.passwordSuccess = saT('password_saved', 'Password saved. You can now log in with it.');
          } else {
            this.passwordError = data?.message || saT('password_save_failed', 'Failed to save the password. Please try again.');
          }
        } catch (error) {
          this.passwordError = saT('network_error', 'Network error. Please try again.');
          console.error('Password save error:', error);
        } finally {
          this.passwordLoading = false;
        }
      },

      startRemovePassword() {
        this.passwordError = '';

        const guardError = this.guardMissing(this.currentPassword);

        if (guardError) {
          this.passwordError = guardError;
          return;
        }

        this.passwordRemoveConfirm = true;
      },

      async removePassword() {
        this.passwordError = '';
        this.passwordSuccess = '';
        this.passwordLoading = true;

        try {
          const data = await this.authedPost('password/remove', {
            ...this.guardFields(this.currentPassword),
            tfa_code: this.tfaCodeForPassword || null,
          });

          if (data.success) {
            window.location.reload();
          } else {
            this.passwordError = data?.message || saT('password_remove_failed', 'Failed to remove the password.');
          }
        } catch (error) {
          this.passwordError = saT('network_error', 'Network error. Please try again.');
          console.error('Password remove error:', error);
        } finally {
          this.passwordLoading = false;
          this.passwordRemoveConfirm = false;
        }
      },

      async tfaGetSecret() {
        this.tfaError = '';
        this.tfaLoading = true;

        try {
          const data = await this.authedPost('tfa/secret');

          if (data.secret) {
            this.tfaSecret = data.secret;
            this.tfaQrCode = data.qr_code;
          } else {
            this.tfaError = data?.message || saT('tfa_setup_failed', 'Failed to start 2FA setup.');
          }
        } catch (error) {
          this.tfaError = saT('network_error', 'Network error. Please try again.');
          console.error('2FA secret error:', error);
        } finally {
          this.tfaLoading = false;
        }
      },

      async tfaEnable() {
        this.tfaError = '';
        this.tfaLoading = true;

        try {
          const data = await this.authedPost('tfa/enable', {
            tfa_code: this.tfaCode
          });

          if (data.success) {
            // Recovery codes are only shown once; keep them on screen until reload.
            this.tfaRecoveryCodes = data.recovery_codes;
            this.tfaSecret = null;
            this.tfaQrCode = null;
            this.tfaCode = '';
          } else {
            this.tfaError = data?.message || saT('invalid_code', 'Invalid code. Please try again.');
          }
        } catch (error) {
          this.tfaError = saT('network_error', 'Network error. Please try again.');
          console.error('2FA enable error:', error);
        } finally {
          this.tfaLoading = false;
        }
      },

      async tfaDisable() {
        this.tfaError = '';
        this.tfaLoading = true;

        try {
          const data = await this.authedPost('tfa/disable', {
            tfa_code: this.tfaCode
          });

          if (data.success) {
            window.location.reload();
          } else {
            this.tfaError = data?.message || saT('invalid_code', 'Invalid code. Please try again.');
          }
        } catch (error) {
          this.tfaError = saT('network_error', 'Network error. Please try again.');
          console.error('2FA disable error:', error);
        } finally {
          this.tfaLoading = false;
        }
      }
    },

    appUnlocks: {
      password: '',
      error: null,
      loading: false,

      all() {
        try {
          const unlocks = JSON.parse(localStorage.getItem('productUnlocks') || '{}');
          return unlocks && typeof unlocks === 'object' && !Array.isArray(unlocks) ? unlocks : {};
        } catch (error) {
          return {};
        }
      },

      tokens() {
        return Object.values(this.all()).filter((token) => typeof token === 'string');
      },

      save(productId, token) {
        const unlocks = this.all();
        unlocks[productId] = token;
        localStorage.setItem('productUnlocks', JSON.stringify(unlocks));
      },

      async submit(productId, productPath, retried = false) {
        if (this.loading) {
          return;
        }

        if (!this.password.trim()) {
          this.error = 'invalid';
          return;
        }

        this.error = null;
        this.loading = true;

        try {
          const response = await fetch(`/product/${encodeURIComponent(productPath)}/unlock`, {
            method: 'POST',
            headers: {
              'Accept': 'application/json',
              'Content-Type': 'application/json',
            },
            credentials: 'same-origin',
            body: JSON.stringify({ password: this.password }),
          });

          if (response.status === 503 && !retried) {
            try {
              sessionStorage.setItem('productUnlockRetry', JSON.stringify({ productId, password: this.password }));
            } catch (error) {}

            window.location.reload();
            return;
          }

          const data = await response.json().catch(() => ({}));

          if (data.success) {
            this.save(productId, data.token);
            window.location.reload();
            return;
          }

          if (response.status === 429) {
            this.error = 'throttled';
          } else if (response.status === 422) {
            this.error = 'invalid';
          } else {
            this.error = 'network';
          }
        } catch (error) {
          this.error = 'network';
        }

        this.loading = false;
      },

      resume(productId, productPath) {
        let pending = null;

        try {
          pending = JSON.parse(sessionStorage.getItem('productUnlockRetry'));
          sessionStorage.removeItem('productUnlockRetry');
        } catch (error) {
          return;
        }

        if (pending?.productId !== productId || typeof pending.password !== 'string') {
          return;
        }

        this.password = pending.password;
        this.submit(productId, productPath, true);
      },
    },

    appMaintenance: {
      modalIsOpen: false,
      modalPassword: '',
      modalError: '',
      modalLoading: false,
      
      modalOpen() {
        this.modalIsOpen = true;
        document.body.style.overflow = 'hidden';

        window.alpineApp.$nextTick(() => {
          window.alpineApp.$refs['appMaintenance.modalPasswordInput'].focus();
        });
      },

      modalClose() {
        this.modalIsOpen = false;
        
        setTimeout(() => {
          this.modalPassword = '';
          this.modalError = '';
        }, 300); // Transition

        document.body.style.overflow = 'auto';
      },

      async modalLogin() {
        this.modalError = '';
        this.modalOtpError = '';
        this.modalLoading = true;

        try {
          const response = await fetch('/maintenance', {
            method: 'POST',
            headers: {
              'Accept': 'application/json',
              'Content-Type': 'application/json',
            },
            credentials: 'same-origin',
            body: JSON.stringify({
              password: this.modalPassword,
            })
          });

          const data = await response.json();

          if (data.success) {
            window.location.href = '/';
          } else {
            this.modalError = data?.message || saT('login_failed', 'Failed to log in. Please try again.');
            this.modalLoading = false;
          }
        } catch (error) {
          this.modalError = saT('network_error', 'Network error. Please try again.');
          this.modalLoading = false;
        }
      },
    },

    init: function () {
      window.alpineApp = this;

      this.appScheme.init();
      this.appCurrency.init();
      this.appCart.init();
      this.appCustomer.init();
      this.appTickets.init();

      window.addEventListener('cart:added', (e) => this.appCartUi.onAdded(e.detail));
    }
  }));

  // Product card hover gallery: pointer position picks the visible image.
  // Review card: shows the "Read more" toggle only when the clamped text actually
  // overflows. Re-measures on full page load (webfont swap can change line wrapping).
  Alpine.data('feedbackCard', () => ({
    expanded: false,
    clamped: false,

    init() {
      this.$nextTick(() => this.measure());
      window.addEventListener('load', () => this.measure(), { once: true });
    },

    measure() {
      if (this.expanded) return;
      this.clamped = [this.$refs.msg, this.$refs.reply].some((el) => el && el.scrollHeight > el.clientHeight + 1);
    },
  }));

  // Search modal: filters pre-rendered result rows by their data-search attribute.
  Alpine.data('searchModal', () => ({
    isOpen: false,
    term: '',
    visibleCount: 0,

    openModal() {
      this.isOpen = true;
      document.body.style.overflow = 'hidden';
      this.$nextTick(() => this.$refs.searchInput?.focus());
    },

    closeModal() {
      this.isOpen = false;
      document.body.style.removeProperty('overflow');
    },

    filter() {
      const term = this.term.trim().toLowerCase();
      let visible = 0;

      this.$root.querySelectorAll('[data-search]').forEach((el) => {
        const match = term !== '' && el.dataset.search.toLowerCase().includes(term);
        el.style.display = match && visible < 8 ? '' : 'none';
        if (match && visible < 8) visible++;
      });

      this.visibleCount = visible;
    },

    submit() {
      if (this.term.trim() !== '') {
        window.location.href = '/products?filters[keyword]=' + encodeURIComponent(this.term.trim());
      }
    },
  }));

  // Language + currency dialog (snippets/locale-picker.njk); choices are staged until apply().
  Alpine.data('localePicker', (currentLang, defaultLang) => ({
    isOpen: false,
    pickedLang: currentLang,
    pickedCur: '',
    startCur: '',
    list: null,
    term: '',
    matches: 0,
    opener: null,

    get dirty() {
      return this.pickedLang !== currentLang || this.pickedCur !== this.startCur;
    },

    openPicker() {
      this.opener = document.activeElement;
      this.startCur = window.alpineApp.appCurrency.currency;
      this.pickedCur = this.startCur;
      this.pickedLang = currentLang;
      this.syncLangFace();
      this.list = null;
      this.term = '';
      this.filter();
      this.isOpen = true;
      document.body.style.overflow = 'hidden';
      this.$nextTick(() => this.$refs.close?.focus());
    },

    closePicker() {
      if (!this.isOpen) return;
      this.isOpen = false;
      this.list = null;
      document.body.style.removeProperty('overflow');
      this.opener?.focus?.();
    },

    onEscape() {
      if (!this.isOpen) return;
      if (this.list) {
        this.closeList();
        return;
      }
      this.closePicker();
    },

    toggleList(name) {
      if (this.list === name) {
        this.list = null;
        return;
      }
      this.list = name;
      this.term = '';
      this.filter();
      this.$nextTick(() => {
        const target = (name === 'lang' && this.$refs.langSearch)
          || this.$root.querySelector(`[data-list="${name}"] [aria-selected="true"]`);
        target?.focus();
      });
    },

    closeList() {
      const field = this.list === 'lang' ? this.$refs.langField : this.$refs.curField;
      this.list = null;
      field?.focus();
    },

    pickLang(code) {
      this.pickedLang = code;
      this.syncLangFace();
      if (this.list) this.closeList();
    },

    pickCur(code) {
      this.pickedCur = code;
      if (this.list) this.closeList();
    },

    syncLangFace() {
      const face = this.$root.querySelector(`[data-lang="${this.pickedLang}"] [data-face]`);
      if (face && this.$refs.langFace) this.$refs.langFace.innerHTML = face.innerHTML;
    },

    filter() {
      const term = this.term.trim().toLowerCase();
      let matches = 0;

      this.$root.querySelectorAll('[data-lang]').forEach((el) => {
        const hit = term === '' || el.dataset.search.includes(term);
        el.style.display = hit ? '' : 'none';
        if (hit) matches++;
      });

      this.matches = matches;
    },

    apply() {
      const appCurrency = window.alpineApp.appCurrency;
      if (this.pickedCur && this.pickedCur !== appCurrency.currency) {
        appCurrency.set(this.pickedCur);
      }

      if (this.pickedLang !== currentLang) {
        if (this.pickedLang === defaultLang) {
          Cookies.remove('locale', { path: '/' });
        } else {
          Cookies.set('locale', this.pickedLang, { expires: 365, path: '/' });
        }

        const url = this.$root.querySelector(`[data-lang="${this.pickedLang}"]`)?.dataset.url;
        if (url) {
          window.location.href = url;
        } else {
          window.location.reload();
        }
        return;
      }

      this.closePicker();
    },

    trap(event) {
      const focusable = [...this.$refs.panel.querySelectorAll('button:not([disabled]), input')]
        .filter((el) => el.offsetParent !== null);
      if (!focusable.length) return;

      const first = focusable[0];
      const last = focusable[focusable.length - 1];

      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    },
  }));

  // Social proof: cycles through server-rendered recent-order cards one at a time.
  Alpine.data('socialProof', (count) => ({
    count,
    index: 0,
    visible: false,
    held: false,
    timer: null,

    init() {
      if (!this.count) return;

      try {
        if (sessionStorage.getItem('socialProofDismissed')) return;
      } catch (e) {
        // sessionStorage unavailable: keep showing
      }

      this.timer = setTimeout(() => this.show(), this.randomBetween(3000, 6000));
    },

    randomBetween(min, max) {
      return Math.floor(Math.random() * (max - min + 1)) + min;
    },

    show() {
      this.visible = true;
      this.timer = setTimeout(() => this.hide(), 7000);
    },

    hide() {
      if (this.held) return;

      this.visible = false;
      this.index++;

      if (this.index < this.count) {
        this.timer = setTimeout(() => this.show(), this.randomBetween(10000, 18000));
      }
    },

    hold() {
      this.held = true;
      clearTimeout(this.timer);
    },

    release() {
      if (!this.held) return;

      this.held = false;
      if (this.visible) this.timer = setTimeout(() => this.hide(), 2500);
    },

    dismiss() {
      clearTimeout(this.timer);
      this.visible = false;
      this.held = false;
      this.index = this.count;

      try {
        sessionStorage.setItem('socialProofDismissed', '1');
      } catch (e) {
        // ignore
      }
    },

    countryName(code) {
      try {
        return new Intl.DisplayNames([document.documentElement.lang || 'en'], { type: 'region' }).of(code.toUpperCase()) || code;
      } catch (e) {
        return code;
      }
    },

    timeAgo(input) {
      const date = new Date(input);
      if (isNaN(date)) return '';

      const formatter = new Intl.RelativeTimeFormat(document.documentElement.lang || 'en');
      const ranges = {
        years: 3600 * 24 * 365,
        months: 3600 * 24 * 30,
        weeks: 3600 * 24 * 7,
        days: 3600 * 24,
        hours: 3600,
        minutes: 60,
      };

      const secondsElapsed = (date.getTime() - Date.now()) / 1000;

      for (const key in ranges) {
        if (ranges[key] < Math.abs(secondsElapsed)) {
          return formatter.format(Math.round(secondsElapsed / ranges[key]), key);
        }
      }

      return 'just now';
    },
  }));
});

// "On this page" rail and reading progress for blog posts and legal pages.
// Needs 4+ headings, and generates its own anchors because the editor emits
// headings without ids. The prose is the .editor next to the nav.
(function () {
  const toc = document.querySelector('.post-toc');
  if (!toc) return;

  const body = toc.parentElement ? toc.parentElement.querySelector('.editor') : null;
  const list = toc.querySelector('.post-toc-list');
  const box = toc.querySelector('.post-toc-scroll');
  const details = toc.querySelector('.post-toc-box');
  if (!body || !list || !details) return;

  const headings = body.querySelectorAll('h2, h3, .e-heading-h2, .e-heading-h3');
  if (headings.length < 4) return;

  // Sticky header height + breathing room; also the scroll-margin-top on .editor headings.
  const header = document.querySelector('.sa-header');
  const measure = () => {
    const sticky = header && getComputedStyle(header).position === 'sticky';
    const px = Math.ceil((sticky ? header.getBoundingClientRect().height : 0) + 24);
    document.documentElement.style.setProperty('--post-toc-offset', px + 'px');
    return px;
  };
  let OFFSET = measure();

  const taken = new Set();
  document.querySelectorAll('[id]').forEach((el) => taken.add(el.id));

  const slugify = (text) =>
    text
      .toLowerCase()
      .trim()
      .replace(/['’]/g, '')
      .replace(/[^\p{L}\p{N}]+/gu, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60);

  const uniqueId = (base) => {
    const stem = base || 'section';
    let id = stem;
    for (let n = 2; taken.has(id); n++) id = stem + '-' + n;
    taken.add(id);
    return id;
  };

  const wide = window.matchMedia('(min-width: 1280px)');
  const links = [];

  headings.forEach((h) => {
    const text = (h.textContent || '').trim();
    if (h.id) taken.add(h.id);
    else h.id = uniqueId(slugify(text));

    const li = document.createElement('li');
    const a = document.createElement('a');
    a.href = '#' + h.id;
    a.textContent = text;
    a.className = 'post-toc-link';
    li.appendChild(a);

    // h3s nest under the preceding h2; an h3 with no h2 before it stays top level.
    const parent = list.lastElementChild;
    const isSub = h.tagName === 'H3' || h.classList.contains('e-heading-h3');
    if (isSub && parent) {
      let nested = parent.querySelector(':scope > .post-toc-sublist');
      if (!nested) {
        nested = document.createElement('ol');
        nested.className = 'post-toc-sublist';
        parent.appendChild(nested);
      }
      nested.appendChild(li);
    } else {
      list.appendChild(li);
    }
    links.push(a);
  });

  let active = -1;
  let ticking = false;

  const update = () => {
    ticking = false;

    // Progress spans the post body, not the document.
    const rect = body.getBoundingClientRect();
    const span = Math.max(rect.height - (window.innerHeight - OFFSET), 1);
    const progress = Math.min(1, Math.max(0, (OFFSET - rect.top) / span));
    toc.style.setProperty('--post-progress', progress.toFixed(4));

    let i = 0;
    for (let n = 0; n < links.length; n++) {
      if (headings[n].getBoundingClientRect().top - OFFSET <= 1) i = n;
      else break;
    }
    if (progress > 0.995) i = links.length - 1;
    if (i === active) return;

    if (links[active]) {
      links[active].classList.remove('is-active');
      links[active].removeAttribute('aria-current');
    }
    active = i;
    links[i].classList.add('is-active');
    links[i].setAttribute('aria-current', 'true');

    if (box && box.scrollHeight > box.clientHeight + 1) {
      const ar = links[i].getBoundingClientRect();
      const br = box.getBoundingClientRect();
      if (ar.top < br.top || ar.bottom > br.bottom) {
        box.scrollTop += ar.top - br.top - (box.clientHeight - ar.height) / 2;
      }
    }
  };

  const onScroll = () => {
    if (ticking) return;
    ticking = true;
    requestAnimationFrame(update);
  };

  // The anchor itself scrolls and writes history; this only moves focus.
  list.addEventListener('click', (e) => {
    const a = e.target.closest('a[href^="#"]');
    if (!a) return;
    const target = document.getElementById(decodeURIComponent(a.hash.slice(1)));
    if (!target) return;
    target.setAttribute('tabindex', '-1');
    requestAnimationFrame(() => target.focus({ preventScroll: true }));
    if (!wide.matches) details.open = false;
  });

  // One box, two shapes: an inline disclosure below xl, an open rail from xl.
  const syncOpen = () => {
    details.open = wide.matches;
  };
  wide.addEventListener('change', syncOpen);
  syncOpen();

  window.addEventListener('scroll', onScroll, { passive: true });
  window.addEventListener('resize', () => { OFFSET = measure(); onScroll(); }, { passive: true });
  update();
  toc.classList.remove('hidden');
})();

// Visit-scoped campaign attribution sent with every checkout request (30-minute sliding window).
(() => {
  const KEY = 'attribution';
  const TTL = 30 * 60 * 1000;
  const UTM_KEYS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content'];
  const stripWww = host => host.toLowerCase().replace(/^www\./, '');

  const read = () => {
    try {
      const stored = JSON.parse(localStorage.getItem(KEY));
      return stored && stored.expires > Date.now() ? stored : null;
    } catch (e) {
      return null;
    }
  };

  const write = data => {
    try { localStorage.setItem(KEY, JSON.stringify({ ...data, expires: Date.now() + TTL })); } catch (e) {}
  };

  window.getAttribution = () => {
    const stored = read();
    if (!stored) return null;
    const { expires, ...attribution } = stored;
    return attribution;
  };

  const capture = () => {
    try {
      const params = new URLSearchParams(window.location.search);
      const utm = {};
      UTM_KEYS.forEach(key => {
        const value = params.get(key);
        if (value) utm[key] = value.slice(0, 100);
      });

      let referrerHost = null;
      if (document.referrer) {
        const host = stripWww(new URL(document.referrer).hostname);
        const own = stripWww(window.location.hostname);
        if (host && host !== own && host !== 'sellauth.com' && !host.endsWith('.sellauth.com')) referrerHost = host;
      }

      const existing = read();
      if (Object.keys(utm).length) {
        write(referrerHost ? { ...utm, referrer_host: referrerHost } : utm);
      } else if (existing) {
        write(window.getAttribution());
      } else if (referrerHost) {
        write({ referrer_host: referrerHost });
      }
    } catch (e) {}
  };

  if (!window.saConsent || window.saConsent.has('analytics')) {
    capture();
  } else {
    const stop = window.saConsent.onChange(state => {
      if (state.analytics) { stop(); capture(); }
    });
  }
})();

/* Falling snow on the .sa-snow canvas; skipped for reduced motion, paused while the tab is hidden. */
(function () {
  var canvas = document.querySelector('.sa-snow');
  if (!canvas) return;
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches || !canvas.getContext) {
    canvas.remove();
    return;
  }

  var ctx = canvas.getContext('2d');
  var density = { light: 0.00005, medium: 0.0001, heavy: 0.00017 }[canvas.dataset.amount] || 0.00005;
  var flakes = [];
  var w = 0;
  var h = 0;
  var raf = 0;
  var last = 0;

  function flake(anywhere) {
    var r = Math.pow(Math.random(), 2) * 2 + 0.7;
    return {
      x: Math.random() * w,
      y: anywhere ? Math.random() * h : -4,
      r: r,
      vy: 0.22 + r * 0.3,
      vx: (Math.random() - 0.5) * 0.25,
      a: 0.2 + Math.random() * 0.45,
      p: Math.random() * 6.283,
      s: 0.004 + Math.random() * 0.01
    };
  }

  function size() {
    var dpr = Math.min(window.devicePixelRatio || 1, 2);
    w = window.innerWidth;
    h = window.innerHeight;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = getComputedStyle(canvas).color;
    var n = Math.min(240, Math.round(w * h * density));
    while (flakes.length < n) flakes.push(flake(true));
    flakes.length = n;
  }

  function frame(t) {
    var dt = last ? Math.min(3, (t - last) / 16.7) : 1;
    last = t;
    ctx.clearRect(0, 0, w, h);
    for (var i = 0; i < flakes.length; i++) {
      var f = flakes[i];
      f.p += f.s * dt;
      f.y += f.vy * dt;
      f.x += (f.vx + Math.sin(f.p) * 0.3) * dt;
      if (f.y > h + 4) flakes[i] = f = flake(false);
      if (f.x > w + 4) f.x = -4;
      else if (f.x < -4) f.x = w + 4;
      ctx.globalAlpha = f.a;
      ctx.beginPath();
      ctx.arc(f.x, f.y, f.r, 0, 6.283);
      ctx.fill();
    }
    raf = window.requestAnimationFrame(frame);
  }

  size();
  var rt;
  window.addEventListener('resize', function () { clearTimeout(rt); rt = setTimeout(size, 120); });
  new MutationObserver(function () { ctx.fillStyle = getComputedStyle(canvas).color; })
    .observe(document.documentElement, { attributes: true, attributeFilter: ['data-scheme'] });
  document.addEventListener('visibilitychange', function () {
    window.cancelAnimationFrame(raf);
    last = 0;
    if (!document.hidden) raf = window.requestAnimationFrame(frame);
  });
  raf = window.requestAnimationFrame(frame);
})();

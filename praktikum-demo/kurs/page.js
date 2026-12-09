const currentUrl = new URL(location.href);
const campaignKeys = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term'];
const languageButtons = document.querySelectorAll('[data-lang]');
const whatsappButtons = document.querySelectorAll('[data-whatsapp]');
const siteLinks = document.querySelectorAll('[data-site-link]');
const messages = {
  ru: 'Здравствуйте! Интересует курс «Бухгалтерия 3 в 1». Подскажите стоимость и дату ближайшей группы.',
  ky: 'Саламатсызбы! «Бухгалтердик эсеп 3 в 1» курсуна кызыгам. Баасын жана жакынкы топтун баштала турган күнүн айтып бериңизчи.'
};
let visitorId;

function setLanguage(language) {
  document.documentElement.lang = language;
  for (const button of languageButtons) {
    button.setAttribute('aria-pressed', String(button.dataset.lang === language));
  }
  for (const link of whatsappButtons) {
    const url = new URL(link.href);
    url.searchParams.set('text', messages[language]);
    link.href = url.href;
  }
  for (const link of siteLinks) {
    const url = new URL(link.href);
    for (const key of campaignKeys) {
      if (currentUrl.searchParams.has(key)) url.searchParams.set(key, currentUrl.searchParams.get(key));
    }
    url.searchParams.set('lang', language);
    link.href = url.href;
  }
}

function anonymousVisitor() {
  if (!visitorId) {
    visitorId = crypto.randomUUID?.() || Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);
    try {
      const key = 'praktikum-anon-visitor';
      visitorId = localStorage.getItem(key) || visitorId;
      localStorage.setItem(key, visitorId);
    } catch {
      // The page also works when storage is unavailable.
    }
  }
  return visitorId;
}

function track(event) {
  const source = currentUrl.searchParams.get('utm_source') ||
    (document.referrer ? new URL(document.referrer).hostname.replace(/^www\./, '') : 'direct');
  const payload = JSON.stringify({
    event, vid: anonymousVisitor(), source,
    campaign: currentUrl.searchParams.get('utm_campaign') || '',
    device: innerWidth < 768 ? 'mobile' : innerWidth < 1100 ? 'tablet' : 'desktop',
    lang: document.documentElement.lang === 'ky' ? 'KG' : 'RU',
    path: location.pathname
  });
  const endpoint = 'https://praktikum-cms-api.onrender.com/event';
  if (!navigator.sendBeacon?.(endpoint, payload)) {
    fetch(endpoint, { method: 'POST', body: payload, keepalive: true, credentials: 'omit' }).catch(() => {});
  }
}

const requestedLanguage = currentUrl.searchParams.get('lang');
setLanguage(requestedLanguage === 'ky' ? 'ky' : 'ru');
for (const button of languageButtons) {
  button.addEventListener('click', () => {
    const language = button.dataset.lang;
    setLanguage(language);
    currentUrl.searchParams.set('lang', language);
    currentUrl.hash = location.hash;
    history.replaceState(null, '', currentUrl);
    track(language === 'ky' ? 'lang_kg' : 'lang_ru');
  });
}
for (const link of whatsappButtons) link.addEventListener('click', () => track('whatsapp_click'));
for (const link of document.querySelectorAll('a[href^="tel:"]')) {
  link.addEventListener('click', () => track('phone_click'));
}
track('page_view');

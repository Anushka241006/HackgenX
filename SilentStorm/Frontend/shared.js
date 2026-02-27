function getApiBase() {
  const saved = localStorage.getItem('wta_api_base');
  if (saved) {
    return saved;
  }

  const host = window.location.hostname;
  if (host === '127.0.0.1' || host === 'localhost') {
    return 'http://127.0.0.1:5000/api';
  }

  if (window.location.origin && window.location.origin.startsWith('http')) {
    return `${window.location.origin}/api`;
  }

  return 'http://127.0.0.1:5000/api';
}

function applySavedTheme() {
  // Light mode is disabled for stability across all pages.
  localStorage.setItem('wta_theme', 'dark');
  document.body.classList.remove('light-theme');
}

const WTA_LANG_KEY = 'wta_lang';
const WTA_LANGS = {
  en: 'English',
  hi: 'हिन्दी',
  mr: 'मराठी',
};

const WTA_TRANSLATIONS = {
  'Login': { hi: 'लॉगिन', mr: 'लॉगिन' },
  'Create Account': { hi: 'खाता बनाएं', mr: 'खाते तयार करा' },
  'Create Citizen Account': { hi: 'नागरिक खाता बनाएं', mr: 'नागरिक खाते तयार करा' },
  'Email': { hi: 'ईमेल', mr: 'ईमेल' },
  'Password': { hi: 'पासवर्ड', mr: 'पासवर्ड' },
  'Name': { hi: 'नाम', mr: 'नाव' },
  'Logout': { hi: 'लॉगआउट', mr: 'लॉगआउट' },
  'Back': { hi: 'वापस', mr: 'मागे' },
  'Overview': { hi: 'अवलोकन', mr: 'आढावा' },
  'Map': { hi: 'नक्शा', mr: 'नकाशा' },
  'Workers': { hi: 'कर्मचारी', mr: 'कामगार' },
  'Tasks': { hi: 'कार्य', mr: 'कामे' },
  'Remove Bin': { hi: 'बिन हटाएँ', mr: 'बिन काढा' },
  'Zones': { hi: 'क्षेत्र', mr: 'झोन्स' },
  'Statistics': { hi: 'आंकड़े', mr: 'सांख्यिकी' },
  'Settings': { hi: 'सेटिंग्स', mr: 'सेटिंग्ज' },
  'System Manager': { hi: 'सिस्टम मैनेजर', mr: 'सिस्टम मॅनेजर' },
  'Authority Accounts': { hi: 'अधिकारी खाते', mr: 'प्राधिकरण खाती' },
  'System Manager Console': { hi: 'सिस्टम मैनेजर कंसोल', mr: 'सिस्टम मॅनेजर कन्सोल' },
  'Admin Dashboard': { hi: 'एडमिन डैशबोर्ड', mr: 'अॅडमिन डॅशबोर्ड' },
  'Admin Map Monitor': { hi: 'एडमिन मैप मॉनिटर', mr: 'अॅडमिन मॅप मॉनिटर' },
  'Worker Panel': { hi: 'वर्कर पैनल', mr: 'वर्कर पॅनेल' },
  'Admin Panel': { hi: 'एडमिन पैनल', mr: 'अॅडमिन पॅनेल' },
  'Worker Management': { hi: 'वर्कर प्रबंधन', mr: 'वर्कर व्यवस्थापन' },
  'All Workers': { hi: 'सभी वर्कर', mr: 'सर्व कामगार' },
  'Live Bin Map': { hi: 'लाइव बिन मैप', mr: 'लाईव्ह बिन मॅप' },
  'Bin Details': { hi: 'बिन विवरण', mr: 'बिन तपशील' },
  'Critical Bins': { hi: 'गंभीर बिन', mr: 'गंभीर बिन' },
  'Prediction': { hi: 'पूर्वानुमान', mr: 'भाकीत' },
  'Zone Risk View': { hi: 'क्षेत्र जोखिम दृश्य', mr: 'झोन जोखीम दृश्य' },
  'Zone Workforce': { hi: 'क्षेत्र कार्यबल', mr: 'झोन कामगार' },
  'Collection Analytics': { hi: 'कलेक्शन एनालिटिक्स', mr: 'कलेक्शन अॅनालिटिक्स' },
  'Day Wise': { hi: 'दिन अनुसार', mr: 'दिवसानुसार' },
  'Weekly': { hi: 'साप्ताहिक', mr: 'साप्ताहिक' },
  'Monthly': { hi: 'मासिक', mr: 'मासिक' },
  'Yearly': { hi: 'वार्षिक', mr: 'वार्षिक' },
  'Admin Statistics': { hi: 'एडमिन आंकड़े', mr: 'अॅडमिन सांख्यिकी' },
  'Total Bins': { hi: 'कुल बिन', mr: 'एकूण बिन' },
  'Full Bins': { hi: 'भरे हुए बिन', mr: 'पूर्ण बिन' },
  'Critical Bins': { hi: 'गंभीर बिन', mr: 'गंभीर बिन' },
  'Cleaned Today': { hi: 'आज साफ किए', mr: 'आज साफ केले' },
  'Active Zones': { hi: 'सक्रिय क्षेत्र', mr: 'सक्रिय झोन्स' },
  'User Dashboard': { hi: 'उपयोगकर्ता डैशबोर्ड', mr: 'वापरकर्ता डॅशबोर्ड' },
  'Nearby Smart Bins': { hi: 'पास के स्मार्ट बिन', mr: 'जवळचे स्मार्ट बिन' },
  'Area Cleanliness': { hi: 'क्षेत्र स्वच्छता', mr: 'परिसर स्वच्छता' },
  'Bin Status': { hi: 'बिन स्थिति', mr: 'बिन स्थिती' },
  'Notifications': { hi: 'सूचनाएं', mr: 'सूचना' },
  'Report Issue': { hi: 'समस्या रिपोर्ट करें', mr: 'समस्या नोंदवा' },
  'Report Overflow': { hi: 'ओवरफ्लो रिपोर्ट', mr: 'ओव्हरफ्लो नोंदवा' },
  'Report Garbage': { hi: 'कचरा रिपोर्ट', mr: 'कचरा नोंदवा' },
  'Assigned Tasks': { hi: 'सौंपे गए कार्य', mr: 'नियुक्त कामे' },
  'Summary': { hi: 'सारांश', mr: 'सारांश' },
  'Updates': { hi: 'अपडेट', mr: 'अपडेट्स' },
  'On Duty': { hi: 'ड्यूटी पर', mr: 'कर्तव्यावर' },
  'Search': { hi: 'खोज', mr: 'शोधा' },
  'Search worker name or email...': { hi: 'वर्कर नाम या ईमेल खोजें...', mr: 'कामगार नाव किंवा ईमेल शोधा...' },
  'Search by name or email...': { hi: 'नाम या ईमेल से खोजें...', mr: 'नाव किंवा ईमेलने शोधा...' },
  'Search zone...': { hi: 'क्षेत्र खोजें...', mr: 'झोन शोधा...' },
  'Search alerts...': { hi: 'अलर्ट खोजें...', mr: 'अलर्ट शोधा...' },
  'Search active alerts...': { hi: 'सक्रिय अलर्ट खोजें...', mr: 'सक्रिय अलर्ट शोधा...' },
  'Select analytics mode': { hi: 'एनालिटिक्स मोड चुनें', mr: 'अॅनालिटिक्स मोड निवडा' },
  'Select analytics date': { hi: 'एनालिटिक्स तारीख चुनें', mr: 'अॅनालिटिक्स तारीख निवडा' },
  'Go to Login / Signup': { hi: 'लॉगिन / साइनअप पर जाएं', mr: 'लॉगिन / साइनअप वर जा' },
  'Book Live Demo': { hi: 'लाइव डेमो बुक करें', mr: 'लाईव्ह डेमो बुक करा' },
  'Talk to Team': { hi: 'टीम से बात करें', mr: 'टीमशी बोला' },
};

Object.assign(WTA_TRANSLATIONS, {
  'Citizen signup is open. Admin and Worker accounts are managed by System Manager only.': {
    hi: 'सिटिजन साइनअप खुला है। एडमिन और वर्कर खाते केवल सिस्टम मैनेजर बनाएगा।',
    mr: 'नागरिक साइनअप खुले आहे. अॅडमिन आणि वर्कर खाती फक्त सिस्टम मॅनेजर तयार करेल.'
  },
  'Login to SilentStorm': { hi: 'SilentStorm में लॉगिन करें', mr: 'SilentStorm मध्ये लॉगिन करा' },
  'Live city waste map': { hi: 'शहर का लाइव कचरा नक्शा', mr: 'शहराचा लाईव्ह कचरा नकाशा' },
  'Live worker movement and status': { hi: 'वर्कर की लाइव लोकेशन और स्थिति', mr: 'कामगारांची लाईव्ह हालचाल आणि स्थिती' },
  'Worker Locations': { hi: 'वर्कर लोकेशन', mr: 'कामगार लोकेशन' },
  'Create Worker Account': { hi: 'वर्कर खाता बनाएं', mr: 'कामगार खाते तयार करा' },
  'Worker name': { hi: 'वर्कर नाम', mr: 'कामगार नाव' },
  'Worker email': { hi: 'वर्कर ईमेल', mr: 'कामगार ईमेल' },
  'Create password': { hi: 'पासवर्ड बनाएं', mr: 'पासवर्ड तयार करा' },
  'Zone (optional, e.g. Zone A)': { hi: 'क्षेत्र (वैकल्पिक, जैसे Zone A)', mr: 'झोन (ऐच्छिक, उदा. Zone A)' },
  'Green: Low overflow risk': { hi: 'हरा: कम ओवरफ्लो जोखिम', mr: 'हिरवा: कमी ओव्हरफ्लो जोखीम' },
  'Yellow: Medium risk': { hi: 'पीला: मध्यम जोखिम', mr: 'पिवळा: मध्यम जोखीम' },
  'Orange: High risk': { hi: 'नारंगी: उच्च जोखिम', mr: 'केशरी: जास्त जोखीम' },
  'Red: Very high / urgent': { hi: 'लाल: बहुत अधिक / तात्कालिक', mr: 'लाल: अत्यंत जास्त / तातडीचे' },
  'Bin Trend (select a bin)': { hi: 'बिन ट्रेंड (बिन चुनें)', mr: 'बिन ट्रेंड (बिन निवडा)' },
  'Click any bin dot to see fill trend.': { hi: 'फिल ट्रेंड देखने के लिए किसी भी बिन डॉट पर क्लिक करें।', mr: 'फिल ट्रेंड पाहण्यासाठी कोणत्याही बिन डॉटवर क्लिक करा.' },
  'Click any assigned bin dot to see fill trend.': { hi: 'ट्रेंड देखने के लिए असाइन किए गए बिन डॉट पर क्लिक करें।', mr: 'ट्रेंड पाहण्यासाठी नियुक्त बिन डॉटवर क्लिक करा.' },
  'Create Authority Account': { hi: 'अधिकारी खाता बनाएं', mr: 'अधिकारी खाते तयार करा' },
  'Update Account': { hi: 'खाता अपडेट करें', mr: 'खाते अपडेट करा' },
  'Remove Account': { hi: 'खाता हटाएं', mr: 'खाते काढा' },
  'Official Accounts': { hi: 'आधिकारिक खाते', mr: 'अधिकृत खाती' },
  'Loading accounts...': { hi: 'खाते लोड हो रहे हैं...', mr: 'खाती लोड होत आहेत...' },
  'Please enter email and password.': { hi: 'कृपया ईमेल और पासवर्ड दर्ज करें।', mr: 'कृपया ईमेल आणि पासवर्ड भरा.' },
  'Please fill all signup fields.': { hi: 'कृपया साइनअप के सभी फ़ील्ड भरें।', mr: 'कृपया साइनअपचे सर्व फील्ड भरा.' },
  'Backend not reachable. Start server and try again.': {
    hi: 'बैकएंड उपलब्ध नहीं है। सर्वर चालू करें और फिर प्रयास करें।',
    mr: 'बॅकएंड उपलब्ध नाही. सर्वर सुरू करा आणि पुन्हा प्रयत्न करा.'
  },
  'Invalid credentials. Try again.': { hi: 'गलत क्रेडेंशियल्स। फिर कोशिश करें।', mr: 'अवैध क्रेडेन्शियल्स. पुन्हा प्रयत्न करा.' }
});

const wtaTextOriginal = new WeakMap();

function getLanguage() {
  const raw = localStorage.getItem(WTA_LANG_KEY);
  if (raw && WTA_LANGS[raw]) return raw;
  return 'en';
}

function setLanguage(lang) {
  const safe = WTA_LANGS[lang] ? lang : 'en';
  localStorage.setItem(WTA_LANG_KEY, safe);
  applyLanguage();
}

function translateText(text, lang) {
  if (!text || lang === 'en') return text;
  const row = WTA_TRANSLATIONS[text];
  return (row && row[lang]) || text;
}

function translateKeepingSpaces(source, lang) {
  const original = String(source ?? '');
  const trimmed = original.trim();
  if (!trimmed) return original;
  const translated = translateText(trimmed, lang);
  const leading = original.match(/^\s*/)?.[0] || '';
  const trailing = original.match(/\s*$/)?.[0] || '';
  return `${leading}${translated}${trailing}`;
}

function applyLanguage(root) {
  const lang = getLanguage();
  const scope = root || document.body;
  if (!scope) return;

  const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT, null);
  let node = walker.nextNode();
  while (node) {
    const parentTag = node.parentElement ? node.parentElement.tagName : '';
    if (parentTag && !['SCRIPT', 'STYLE', 'TEXTAREA'].includes(parentTag)) {
      if (!wtaTextOriginal.has(node)) {
        wtaTextOriginal.set(node, node.nodeValue);
      }
      const original = wtaTextOriginal.get(node);
      node.nodeValue = translateKeepingSpaces(original, lang);
    }
    node = walker.nextNode();
  }

  const attrTargets = scope.querySelectorAll('[placeholder],[title],[aria-label]');
  attrTargets.forEach((el) => {
    ['placeholder', 'title', 'aria-label'].forEach((attr) => {
      const value = el.getAttribute(attr);
      if (!value) return;
      const key = `wtaOrig${attr.replace(/[^a-zA-Z]/g, '')}`;
      if (!el.dataset[key]) {
        el.dataset[key] = value;
      }
      const original = el.dataset[key];
      el.setAttribute(attr, translateText(original, lang));
    });
  });

  const chip = document.getElementById('wta-lang-label');
  if (chip) {
    chip.textContent = lang === 'hi' ? 'भाषा' : (lang === 'mr' ? 'भाषा' : 'Language');
  }
}

function mountLanguageSwitcher() {
  if (!document.body || document.getElementById('wta-lang-switcher')) return;
  const wrap = document.createElement('div');
  wrap.id = 'wta-lang-switcher';
  wrap.style.cssText = [
    'position:fixed',
    'right:14px',
    'bottom:14px',
    'z-index:10000',
    'display:flex',
    'align-items:center',
    'gap:8px',
    'padding:8px 10px',
    'border-radius:12px',
    'border:1px solid rgba(126,185,255,0.28)',
    'background:rgba(7,18,43,0.92)',
    'box-shadow:0 10px 24px rgba(0,9,24,0.46)',
    'font-family:Manrope,sans-serif',
    'font-size:12px',
    'color:#cfe7ff',
  ].join(';');

  const label = document.createElement('span');
  label.id = 'wta-lang-label';
  label.textContent = 'Language';

  const select = document.createElement('select');
  select.id = 'wta-lang-select';
  select.style.cssText = [
    'background:#0d2854',
    'color:#eaf4ff',
    'border:1px solid rgba(126,185,255,0.3)',
    'border-radius:8px',
    'padding:4px 6px',
    'font-size:12px',
  ].join(';');
  Object.entries(WTA_LANGS).forEach(([code, text]) => {
    const option = document.createElement('option');
    option.value = code;
    option.textContent = text;
    select.appendChild(option);
  });
  select.value = getLanguage();
  select.addEventListener('change', () => setLanguage(select.value));

  wrap.appendChild(label);
  wrap.appendChild(select);
  document.body.appendChild(wrap);
}

let wtaLangObserverBound = false;
function bindLanguageObserver() {
  if (wtaLangObserverBound || !document.body) return;
  wtaLangObserverBound = true;
  let queued = false;
  const observer = new MutationObserver(() => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => {
      queued = false;
      applyLanguage();
    });
  });
  observer.observe(document.body, { childList: true, subtree: true });
}

window.WTA = window.WTA || {};
window.WTA.getApiBase = getApiBase;
window.WTA.applySavedTheme = applySavedTheme;
window.WTA.getLanguage = getLanguage;
window.WTA.setLanguage = setLanguage;
window.WTA.applyLanguage = applyLanguage;

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      applySavedTheme();
      mountLanguageSwitcher();
      applyLanguage();
      bindLanguageObserver();
    });
  } else {
    applySavedTheme();
    mountLanguageSwitcher();
    applyLanguage();
    bindLanguageObserver();
  }
}

require('dotenv').config();
const axios = require('axios');
const cheerio = require('cheerio');

// Configuration
const TELEGRAM_TOKEN = process.env.TELEGRAM_TOKEN;
const TELEGRAM_CHAT_ID = process.env.TELEGRAM_CHAT_ID;
const VINTED_SEARCH_URL = process.env.VINTED_SEARCH_URL;
const INTERVAL_MS = 60000; // 60 secondes

// Stockage des IDs déjà vus (en mémoire)
const seenItemIds = new Set();

// Liste de User-Agents réalistes pour rotation
const USER_AGENTS = [
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64; AppleWebKit/537.36 (KHTML, like Gecko) Chrome/119.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:121.0) Gecko/20100101 Firefox/121.0',
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1'
];

/**
 * Retourne un User-Agent aléatoire
 */
function getRandomUserAgent() {
  return USER_AGENTS[Math.floor(Math.random() * USER_AGENTS.length)];
}

/**
 * Récupère les articles depuis Vinted via l'API
 */
async function fetchVintedItems() {
  const userAgent = getRandomUserAgent();

  const headers = {
    'User-Agent': userAgent,
    'Accept': 'application/json, text/plain, */*',
    'Accept-Language': 'fr-FR,fr;q=0.9,en-US;q=0.8,en;q=0.7',
    'Accept-Encoding': 'gzip, deflate, br',
    'Referer': 'https://www.vinted.fr/',
    'Origin': 'https://www.vinted.fr',
    'Connection': 'keep-alive',
    'Sec-Fetch-Dest': 'empty',
    'Sec-Fetch-Mode': 'cors',
    'Sec-Fetch-Site': 'same-origin'
  };

  try {
    const response = await axios.get(VINTED_SEARCH_URL, {
      headers,
      timeout: 15000,
      validateStatus: (status) => status < 500
    });

    if (response.status === 200 && response.data) {
      return response.data.items || [];
    }

    console.error(`[ERREUR] Status ${response.status} reçu de Vinted`);
    return [];
  } catch (error) {
    if (error.response) {
      console.error(`[ERREUR] HTTP ${error.response.status}: ${error.response.statusText}`);
    } else if (error.code === 'ECONNABORTED') {
      console.error('[ERREUR] Timeout de la requête');
    } else {
      console.error(`[ERREUR] ${error.message}`);
    }
    return [];
  }
}

/**
 * Extrait les informations d'un article Vinted
 */
function parseItem(item) {
  const data = item;

  return {
    id: data.id || data.id?.toString(),
    title: data.title || 'Titre non disponible',
    brand: data.brand_title || data.brand?.name || 'Marque inconnue',
    size: data.size_title || data.size?.name || 'Taille non précisée',
    price: data.price ? `${data.price} €` : 'Prix non disponible',
    condition: data.status_title || data.status?.name || 'État non précisé',
    photo: data.photos?.[0]?.url || data.photo?.full_size_url || null,
    url: `https://www.vinted.fr/items/${data.id}`
  };
}

/**
 * Échappe les caractères spéciaux HTML
 */
function escapeHtml(text) {
  if (!text) return '';
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * Envoie une notification Telegram avec photo
 */
async function sendTelegramNotification(item) {
  const caption = `<b>Nouvel article détecté</b>

<b> Nom:</b> ${escapeHtml(item.title)}
<b> Marque:</b> ${escapeHtml(item.brand)}
<b> Taille:</b> ${escapeHtml(item.size)}
<b> Prix:</b> ${escapeHtml(item.price)}
<b> État:</b> ${escapeHtml(item.condition)}

👉 <a href="${item.url}">ACHETER SUR VINTED</a>`;

  const params = {
    chat_id: TELEGRAM_CHAT_ID,
    caption: caption,
    parse_mode: 'HTML'
  };

  try {
    if (item.photo) {
      // Utiliser sendPhoto si une image est disponible
      const url = `https://api.telegram.org/bot${TELEGRAM_TOKEN}/sendPhoto`;
      params.photo = item.photo;
      await axios.post(url, params, { timeout: 10000 });
    } else {
      // Sinon envoyer un message texte simple
      const url = `https://api.telegram.org/bot${TELEGRAM_TOKEN}/sendMessage`;
      await axios.post(url, params, { timeout: 10000 });
    }

    console.log(`[OK] Notification envoyée pour: ${item.title}`);
  } catch (error) {
    console.error(`[ERREUR Telegram] ${error.message}`);

    // Retry sans photo si échec avec photo
    if (item.photo) {
      try {
        const url = `https://api.telegram.org/bot${TELEGRAM_TOKEN}/sendMessage`;
        delete params.photo;
        await axios.post(url, params, { timeout: 10000 });
        console.log(`[OK] Notification texte envoyée pour: ${item.title}`);
      } catch (retryError) {
        console.error(`[ERREUR Telegram retry] ${retryError.message}`);
      }
    }
  }
}

/**
 * Boucle principale de vérification
 */
async function checkForNewItems() {
  console.log(`\n[${new Date().toLocaleString('fr-FR')}] Vérification des nouveaux articles...`);

  const items = await fetchVintedItems();

  if (items.length === 0) {
    console.log('[INFO] Aucun article récupéré');
    return;
  }

  let newItemsCount = 0;

  for (const rawItem of items) {
    const item = parseItem(rawItem);
    const itemId = item.id?.toString();

    if (!itemId) continue;

    // Vérifier si l'article a déjà été vu
    if (seenItemIds.has(itemId)) {
      continue;
    }

    // Nouvel article détecté
    seenItemIds.add(itemId);
    newItemsCount++;

    console.log(`[NOUVEAU] ${item.title} - ${item.price} - ${item.brand}`);

    // Envoyer la notification Telegram
    await sendTelegramNotification(item);

    // Petit délai entre les notifications pour éviter le spam
    await new Promise(resolve => setTimeout(resolve, 500));
  }

  if (newItemsCount === 0) {
    console.log('[INFO] Aucun nouvel article');
  } else {
    console.log(`[INFO] ${newItemsCount} nouveau(x) article(s) détecté(s)`);
  }
}

/**
 * Vérifie la configuration au démarrage
 */
function validateConfig() {
  const missing = [];

  if (!TELEGRAM_TOKEN) missing.push('TELEGRAM_TOKEN');
  if (!TELEGRAM_CHAT_ID) missing.push('TELEGRAM_CHAT_ID');
  if (!VINTED_SEARCH_URL) missing.push('VINTED_SEARCH_URL');

  if (missing.length > 0) {
    console.error(`[ERREUR] Variables d'environnement manquantes: ${missing.join(', ')}`);
    console.error('[ERREUR] Vérifiez votre fichier .env');
    process.exit(1);
  }

  console.log('[OK] Configuration validée');
}

/**
 * Point d'entrée principal
 */
async function main() {
  console.log('======================================');
  console.log('   Vinted Sniper Bot v1.0.0');
  console.log('======================================\n');

  validateConfig();

  // Première vérification immédiate
  await checkForNewItems();

  // Boucle périodique toutes les 60 secondes
  setInterval(checkForNewItems, INTERVAL_MS);

  console.log(`\n[OK] Bot actif - Vérification toutes les ${INTERVAL_MS / 1000} secondes`);
  console.log('[INFO] Appuyez sur Ctrl+C pour arrêter le bot\n');
}

// Gestion propre de l'arrêt
process.on('SIGINT', () => {
  console.log('\n[INFO] Arrêt du bot...');
  process.exit(0);
});

process.on('SIGTERM', () => {
  console.log('\n[INFO] Arrêt du bot...');
  process.exit(0);
});

// Démarrage
main().catch(error => {
  console.error(`[ERREUR FATALE] ${error.message}`);
  process.exit(1);
});

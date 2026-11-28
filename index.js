require("dotenv").config({ override: true });
console.log("🔄 Chargement des modules...");
const { Client, GatewayIntentBits, Events, MessageFlags } = require("discord.js");
console.log("✅ Discord.js chargé");
const client = new Client({ 
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent, // Requis pour lire le texte des résumés de transaction
  ],
  rest: { timeout: 60000 },
  ws: { 
    large_threshold: 50,
    properties: {
      browser: 'Discord Client'
    }
  }
});
console.log("✅ Client Discord créé");
const buttonsHandler = require("./src/interactions/buttons");
const commandsHandler = require("./src/interactions/commands");
console.log("✅ Handlers chargés");

const resolvedToken = process.env.DISCORD_TOKEN;

client.on("interactionCreate", async (interaction) => {
  // Lightweight log to confirm the bot receives interactions
  if (interaction.isButton && interaction.isButton()) {
    console.log(`[interaction] button ${interaction.customId} from ${interaction.user?.id || "unknown"}`);
  }
  try {
    await buttonsHandler(interaction, client);
  } catch (err) {
    console.error('[interactions] handler error', err);
    // try to notify user if interaction still valid; otherwise fallback to channel message
    try {
      if (!interaction.replied && !interaction.deferred && !interaction._invalid) {
        await interaction.followUp({ content: '❌ Erreur interne lors du traitement de l\'interaction.', flags: MessageFlags.Ephemeral }).catch(() => {});
      } else if (interaction.channel) {
        await interaction.channel.send('❌ Erreur interne lors du traitement de l\'interaction.').catch(() => {});
      }
    } catch (e) {
      const code = e?.code || e?.rawError?.code;
      if (code === 10062 || code === 40060) {
        interaction._invalid = true;
        try { if (interaction.channel) await interaction.channel.send('❌ Erreur interne lors du traitement de l\'interaction.').catch(() => {}); } catch (e2) {}
      }
    }
  }
});

// global handlers to avoid process crash on unexpected errors
client.on('error', (err) => {
  console.error('[discord] client error', err);
});
process.on('unhandledRejection', (reason, p) => {
  console.error('[process] unhandledRejection', reason, p);
});

// envoi du bouton pour créer le ticket dans le salon menu
client.once(Events.ClientReady, async (c) => {
  clearTimeout(loginTimeout);
  clearInterval(progressInterval);
  console.log(`✅ Connecté en tant que ${c.user.tag} après ${Math.round((Date.now() - startTime) / 1000)}s`);
  
  // Initialiser les commandes slash
  try {
    commandsHandler(c);
    console.log('✅ Gestionnaire des commandes slash initialisé');
  } catch (err) {
    console.error('[startup] Erreur lors de l\'initialisation des commandes:', err);
  }
  
  try {
    const menuModule = require('./src/messages/menu');
    const channel = await c.channels.fetch(process.env.ID_SALON_MENU);
    if (channel) {
      await menuModule(channel);
    } else {
      console.error(`[startup] Le salon menu avec l'ID ${process.env.ID_SALON_MENU} est introuvable.`);
    }
  } catch (err) {
    console.error("[startup] Erreur lors de l'envoi du message dans le salon menu:", err);
  }

  try {
    const parkingModule = require('./src/messages/parking');
    await parkingModule(c);
  } catch (err) {
    console.error('[startup] Erreur lors de l\'initialisation du tableau parking:', err);
  }
});

console.log("🔄 Connexion au bot Discord...");

// Vérifier que le token existe
if (!resolvedToken) {
  console.error("❌ Aucun token détecté. Renseigne DISCORD_TOKEN dans ton fichier .env.");
  process.exit(1);
}
console.log(`🔑 Token détecté (longueur: ${resolvedToken.length} caractères)`);

// Timeout de 120 secondes pour connexion réseau lente
let connectionAttempts = 0;
const loginTimeout = setTimeout(() => {
  console.error("❌ TIMEOUT: Le bot n'a pas pu se connecter après 120 secondes.");
  console.error("Causes possibles:");
  console.error("  1. Token Discord invalide ou expiré");
  console.error("  2. Intents non activés dans Discord Developer Portal");
  console.error("  3. Bot non invité sur le serveur Discord");
  console.error("  4. Blocage WebSocket vers gateway.discord.gg (pare-feu / hébergeur)");
  console.error("Tentatives effectuées:", connectionAttempts);
  process.exit(1);
}, 120000);

// Log de progression toutes les 10 secondes
const progressInterval = setInterval(() => {
  console.log(`[connection] En attente de connexion au gateway Discord... (${Math.round((Date.now() - startTime) / 1000)}s)`);
}, 10000);

const startTime = Date.now();

// Plus de détails sur l'erreur de connexion
client.login(resolvedToken).catch(err => {
  clearTimeout(loginTimeout);
  clearInterval(progressInterval);
  connectionAttempts++;
  console.error("❌ ERREUR DE CONNEXION:");
  console.error("Message:", err.message);
  console.error("Code:", err.code);
  console.error("Détails complets:", err);
  process.exit(1);
});

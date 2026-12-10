const { ActionRowBuilder, ButtonBuilder, ButtonStyle } = require("discord.js");
const { getDisabledSaleCategories } = require("../interactions/commands");

const CATEGORIES = [
  { id: "tank", label: "🛡️ War Eco Tank" },
  { id: "plane", label: "✈️ War Eco Plane" },
  { id: "ship", label: "🚢 War Eco Ship" },
  { id: "wagon", label: "🚃 War Eco Wagon" },
  { id: "structure", label: "🏗️ War Eco Structure" }
];
const MENU_MARKER = "\u200b\u200c\u200d";
const LEGACY_MENU_MARKER = "WAR_ECO_MENU_V1";

const buildMenuOptions = (guildId) => {
  const disabled = getDisabledSaleCategories(guildId);
  const activeCategories = CATEGORIES.filter(category => !disabled.has(category.id));
  const components = [];

  for (let i = 0; i < activeCategories.length; i += 4) {
    const row = new ActionRowBuilder();
    for (const category of activeCategories.slice(i, i + 4)) {
      row.addComponents(
        new ButtonBuilder()
          .setCustomId(`open_ticket_${category.id}`)
          .setLabel(category.label)
          .setStyle(ButtonStyle.Primary)
      );
    }
    components.push(row);
  }

  return {
    content: activeCategories.length
      ? `${MENU_MARKER}\n🎫 **Choose a category to place an order:**`
      : `${MENU_MARKER}\n🎫 **No War Eco category is currently available.**`,
    components
  };
};

const findMenuMessage = async (channel) => {
  const messages = await channel.messages.fetch({ limit: 50 });
  return messages.find(message =>
    message.author?.id === channel.client.user.id
    && typeof message.content === "string"
    && (message.content.includes(MENU_MARKER)
      || message.content.includes(LEGACY_MENU_MARKER)
      || message.content.includes("Choose a category to place an order")
      || message.content.includes("Choisis une catégorie pour passer commande"))
  );
};

const renderMenu = async (channel) => {
  const options = buildMenuOptions(channel.guild?.id);
  const existingMessage = await findMenuMessage(channel);

  if (existingMessage) {
    await existingMessage.edit(options);
    return existingMessage;
  }

  return channel.send(options);
};

module.exports = renderMenu;
module.exports.renderMenu = renderMenu;

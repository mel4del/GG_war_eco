const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle
} = require("discord.js");
const fs = require("fs").promises;
const path = require("path");

const MAX_SLOTS = 15;
const SLOT_TTL_MS = 48 * 60 * 60 * 1000;
const ALLOWED_VEHICLES = new Set(["BT", "FBT", "SPG"]);
const PARKING_FILE = path.join(__dirname, "..", "data", "parking_board.json");
const PARKING_CHANNEL_ID = process.env.PARKING_CHANNEL_ID || "1485327767733010544";

let writeQueue = Promise.resolve();

const generateSlotId = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

const runWithLock = async (fn) => {
  writeQueue = writeQueue.then(fn, fn);
  return writeQueue;
};

const sanitizeRegiment = (value) => {
  if (typeof value !== "string") return "";
  return value.replace(/[\r\n\t]+/g, " ").trim().slice(0, 30);
};

const formatRemaining = (expiresAt) => {
  const ts = Math.floor(Number(expiresAt) / 1000);
  if (!Number.isFinite(ts) || ts <= 0) return "expire";
  return `<t:${ts}:R>`;
};

const pruneExpiredSlots = (slots) => {
  const now = Date.now();
  const pruned = slots.filter((slot) => Number(slot.expiresAt) > now);
  return {
    changed: pruned.length !== slots.length,
    slots: pruned
  };
};

const normalizeState = (state) => {
  const safe = state && typeof state === "object" ? state : {};
  const now = Date.now();
  const slots = Array.isArray(safe.slots)
    ? safe.slots
        .filter((slot) => slot && typeof slot.userId === "string" && ALLOWED_VEHICLES.has(slot.vehicle))
        .map((slot) => ({
          slotId: (typeof slot.slotId === "string" && slot.slotId.trim()) ? slot.slotId.trim() : generateSlotId(),
          userId: slot.userId,
          vehicle: slot.vehicle,
          regiment: sanitizeRegiment(slot.regiment || ""),
          expiresAt: Number(slot.expiresAt) > 0 ? Number(slot.expiresAt) : (now + SLOT_TTL_MS),
          inUse: slot.inUse === true
        }))
        .slice(0, MAX_SLOTS)
    : [];

  return {
    messageId: typeof safe.messageId === "string" ? safe.messageId : null,
    slots
  };
};

const readState = async () => {
  try {
    const txt = await fs.readFile(PARKING_FILE, "utf8");
    return normalizeState(JSON.parse(txt));
  } catch (e) {
    return normalizeState(null);
  }
};

const writeState = async (state) => {
  const normalized = normalizeState(state);
  await fs.mkdir(path.dirname(PARKING_FILE), { recursive: true });
  await fs.writeFile(PARKING_FILE, JSON.stringify(normalized, null, 2), "utf8");
  return normalized;
};

const buildContent = (state) => {
  const slots = state.slots || [];
  const counts = { BT: 0, FBT: 0, SPG: 0 };

  for (const slot of slots) {
    counts[slot.vehicle] += 1;
  }

  const lines = [
    "PARKING_BOARD_V1",
    "",
    "**Parking vehicules (15 places)**",
    "Choisis BT/FBT/SPG, renseigne ton regiment, puis garde ton timer actif (48h).",
    ""
  ];

  for (let i = 0; i < MAX_SLOTS; i += 1) {
    const slot = slots[i];
    if (!slot) {
      lines.push(`${i + 1}. Libre`);
      continue;
    }

    const regimentTxt = slot.regiment ? ` | Reg: ${slot.regiment}` : "";
    const timerTxt = formatRemaining(slot.expiresAt);
    const refTxt = slot.slotId ? ` [${slot.slotId.slice(-4)}]` : "";
    const usedTag = slot.inUse ? " 🚀 EN UTIL" : "";
    lines.push(`${i + 1}. ${slot.vehicle}${refTxt}${usedTag} - <@${slot.userId}>${regimentTxt} | Timer: ${timerTxt}`);
  }

  lines.push("");
  lines.push(`Occupes: ${slots.length}/${MAX_SLOTS}`);
  lines.push(`BT: ${counts.BT} | FBT: ${counts.FBT} | SPG: ${counts.SPG}`);

  return lines.join("\n");
};

const buildComponents = (state) => {
  const isFull = (state.slots || []).length >= MAX_SLOTS;
  const hasAny = (state.slots || []).length > 0;

  const addRow = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId("parking_join_bt")
      .setLabel("+1 BT")
      .setStyle(ButtonStyle.Primary)
      .setDisabled(isFull),
    new ButtonBuilder()
      .setCustomId("parking_join_fbt")
      .setLabel("+1 FBT")
      .setStyle(ButtonStyle.Primary)
      .setDisabled(isFull),
    new ButtonBuilder()
      .setCustomId("parking_join_spg")
      .setLabel("+1 SPG")
      .setStyle(ButtonStyle.Primary)
      .setDisabled(isFull)
  );

  const utilityRow = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId("parking_refresh_timer")
      .setLabel("Refresh mon tank (48h)")
      .setStyle(ButtonStyle.Success),
    new ButtonBuilder()
      .setCustomId("parking_leave")
      .setLabel("Retirer ma place")
      .setStyle(ButtonStyle.Danger)
      .setDisabled(!hasAny),
    new ButtonBuilder()
      .setCustomId("parking_refresh")
      .setLabel("Actualiser")
      .setStyle(ButtonStyle.Secondary)
  );

  const adminRow = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId("parking_mark_inuse")
      .setLabel("🚀 Marquer en utilisation")
      .setStyle(ButtonStyle.Primary)
      .setDisabled(!hasAny),
    new ButtonBuilder()
      .setCustomId("parking_clear_all")
      .setLabel("🗑️ Vider tout")
      .setStyle(ButtonStyle.Danger)
      .setDisabled(!hasAny)
  );

  return [addRow, utilityRow, adminRow];
};

const fetchBoardMessage = async (channel, messageId) => {
  if (!messageId) return null;
  try {
    return await channel.messages.fetch(messageId);
  } catch (e) {
    return null;
  }
};

const findBoardMessage = async (channel) => {
  try {
    const messages = await channel.messages.fetch({ limit: 50 });
    for (const msg of messages.values()) {
      if (!msg.author || msg.author.id !== channel.client.user.id) continue;
      if (typeof msg.content === "string" && msg.content.includes("PARKING_BOARD_V1")) return msg;
    }
  } catch (e) {
    // ignore and let caller create a new board message
  }
  return null;
};

const renderBoard = async (channel, preferredMessageId = null) => {
  return runWithLock(async () => {
    const state = await readState();
    const pruned = pruneExpiredSlots(state.slots || []);
    const effectiveState = pruned.changed ? await writeState({ ...state, slots: pruned.slots }) : state;
    const content = buildContent(effectiveState);
    const components = buildComponents(effectiveState);

    let msg = await fetchBoardMessage(channel, preferredMessageId || effectiveState.messageId);
    if (!msg) msg = await findBoardMessage(channel);

    if (msg) {
      await msg.edit({ content, components });
      if (effectiveState.messageId !== msg.id) {
        await writeState({ ...effectiveState, messageId: msg.id });
      }
      return { state: { ...effectiveState, messageId: msg.id }, message: msg };
    }

    const created = await channel.send({ content, components });
    const nextState = await writeState({ ...effectiveState, messageId: created.id });
    return { state: nextState, message: created };
  });
};

const upsertSlot = async (userId, vehicle, regiment = "") => {
  if (!ALLOWED_VEHICLES.has(vehicle)) return { ok: false, reason: "invalid_vehicle" };

  return runWithLock(async () => {
    const state = await readState();
    const pruned = pruneExpiredSlots(state.slots || []);
    const slots = [...pruned.slots];
    const expiresAt = Date.now() + SLOT_TTL_MS;
    const safeRegiment = sanitizeRegiment(regiment);

    if (slots.length >= MAX_SLOTS) {
      return { ok: false, reason: "full", state: { ...state, slots } };
    }

    slots.push({ slotId: generateSlotId(), userId, vehicle, regiment: safeRegiment, expiresAt });
    const nextState = await writeState({ ...state, slots });
    return { ok: true, status: "added", vehicle, state: nextState };
  });
};

const listUserSlots = async (userId) => {
  return runWithLock(async () => {
    const state = await readState();
    const pruned = pruneExpiredSlots(state.slots || []);
    if (pruned.changed) await writeState({ ...state, slots: pruned.slots });
    return pruned.slots.filter((slot) => slot.userId === userId);
  });
};

const removeSlot = async (userId, slotId = null) => {
  return runWithLock(async () => {
    const state = await readState();
    const pruned = pruneExpiredSlots(state.slots || []);
    let nextSlots = pruned.slots;
    if (slotId) {
      nextSlots = pruned.slots.filter((slot) => !(slot.userId === userId && slot.slotId === slotId));
    } else {
      let removed = false;
      nextSlots = pruned.slots.filter((slot) => {
        if (!removed && slot.userId === userId) {
          removed = true;
          return false;
        }
        return true;
      });
    }

    if (nextSlots.length === pruned.slots.length) {
      return { ok: false, reason: "not_found", state: { ...state, slots: pruned.slots } };
    }

    const nextState = await writeState({ ...state, slots: nextSlots });
    return { ok: true, state: nextState };
  });
};

const refreshTimer = async (userId, slotId = null) => {
  return runWithLock(async () => {
    const state = await readState();
    const pruned = pruneExpiredSlots(state.slots || []);
    const slots = [...pruned.slots];
    const index = slotId
      ? slots.findIndex((slot) => slot.userId === userId && slot.slotId === slotId)
      : slots.findIndex((slot) => slot.userId === userId);

    if (index < 0) {
      return { ok: false, reason: "not_found", state: { ...state, slots } };
    }

    slots[index] = {
      ...slots[index],
      expiresAt: Date.now() + SLOT_TTL_MS
    };

    const nextState = await writeState({ ...state, slots });
    return { ok: true, state: nextState };
  });
};

const markSlotInUse = async (userId, slotId = null) => {
  return runWithLock(async () => {
    const state = await readState();
    const pruned = pruneExpiredSlots(state.slots || []);
    const slots = [...pruned.slots];
    const index = slotId
      ? slots.findIndex((slot) => slot.userId === userId && slot.slotId === slotId)
      : slots.findIndex((slot) => slot.userId === userId);

    if (index < 0) {
      return { ok: false, reason: "not_found", state: { ...state, slots } };
    }

    slots[index] = {
      ...slots[index],
      inUse: !slots[index].inUse
    };

    const nextState = await writeState({ ...state, slots });
    return { ok: true, state: nextState };
  });
};

const clearAllSlots = async () => {
  return runWithLock(async () => {
    const state = await readState();
    const nextState = await writeState({ ...state, slots: [] });
    return { ok: true, state: nextState };
  });
};

module.exports = {
  MAX_SLOTS,
  PARKING_CHANNEL_ID,
  readState,
  renderBoard,
  upsertSlot,
  listUserSlots,
  removeSlot,
  refreshTimer,
  markSlotInUse,
  clearAllSlots
};

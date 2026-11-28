const parkingBoard = require("../ui/parkingBoard");

let parkingRefreshTimer = null;
const REFRESH_INTERVAL_MS = 60 * 1000;

module.exports = async (client) => {
  try {
    const channel = await client.channels.fetch(parkingBoard.PARKING_CHANNEL_ID);
    if (!channel || !channel.isTextBased || !channel.isTextBased()) {
      console.error(`[parking] salon introuvable/non textuel: ${parkingBoard.PARKING_CHANNEL_ID}`);
      return;
    }

    await parkingBoard.renderBoard(channel);
    console.log(`[parking] tableau initialise dans ${channel.id}`);

    if (parkingRefreshTimer) clearInterval(parkingRefreshTimer);
    parkingRefreshTimer = setInterval(async () => {
      try {
        await parkingBoard.renderBoard(channel);
      } catch (err) {
        console.error("[parking] erreur refresh auto", err);
      }
    }, REFRESH_INTERVAL_MS);
  } catch (err) {
    console.error("[parking] erreur initialisation tableau", err);
  }
};

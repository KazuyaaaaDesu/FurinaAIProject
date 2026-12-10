export function resetTextHistory(histories, guildId, userId) {
  return histories.delete(`text:${guildId}:${userId}`);
}

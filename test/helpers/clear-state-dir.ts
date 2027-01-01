// Preloaded by `npm test`: an exported TELRA_STATE_DIR outranks a test's temporary
// runtime directory, so test daemons would open the developer's saved workers.
delete process.env.TELRA_STATE_DIR;
delete process.env.TELRA_HOST;
// Test daemons would otherwise notify the developer about their mock workers.
process.env.TELRA_NOTIFICATIONS = "0";

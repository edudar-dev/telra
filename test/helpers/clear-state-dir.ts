// Preloaded by `npm test`: an exported TELRA_STATE_DIR outranks a test's temporary
// runtime directory, so test daemons would open the developer's saved workers.
delete process.env.TELRA_STATE_DIR;

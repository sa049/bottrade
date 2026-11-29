#!/usr/bin/env node
const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  if (i === -1) return undefined;
  const next = args[i + 1];
  return next && !next.startsWith('--') ? next : '';
};

if (flag('--port') !== undefined) process.env.PORT = String(Number(flag('--port')) || 8080);
if (flag('--token') !== undefined) process.env.TICKDECK_TOKEN = flag('--token');
if (args.includes('--headless')) process.env.TICKDECK_HEADLESS = '1';

const { HOST, PORT, TOKEN, HEADLESS } = await import('./src/config.js');
const { createApp } = await import('./src/app.js');

const app = await createApp();
app.server.listen(PORT, HOST, () => {
  const shown = HOST === '0.0.0.0' ? '127.0.0.1' : HOST;
  console.log(`\n  TickDeck trading desk`);
  console.log(`  dashboard  ${HEADLESS ? '(headless — API only)' : `http://${shown}:${PORT}`}`);
  console.log(`  api        http://${shown}:${PORT}/api/bot`);
  console.log(`  database   ${process.env.TICKDECK_DB || 'data/tickdeck.db'}`);
  if (TOKEN) {
    console.log(`  auth       token required — open http://${shown}:${PORT}/?token=… on the other device`);
    console.log(`             or use: curl -H "Authorization: Bearer $TICKDECK_TOKEN" …/api/bot`);
  } else {
    console.log('  auth       open — set TICKDECK_TOKEN (or --token) before exposing this desk to a network');
  }
  console.log('');
});

const shutdown = async (signal) => {
  console.log(`\n${signal} received — closing the desk`);
  try {
    await app.close();
  } finally {
    process.exit(0);
  }
};

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

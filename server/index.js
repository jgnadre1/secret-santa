'use strict';
const { createApp } = require('./app');

const app = createApp(); // throws a clear message if DATABASE_URL is missing
const port = Number(process.env.PORT || 5000);
const server = app.listen(port, '0.0.0.0', () => {
  console.log(`Secret Santa is running on port ${port}`);
});

// Create the tables now (retried on every request if the database is still waking up).
app.locals.ensureSchema().then(
  () => console.log('Database ready'),
  (e) => console.error('Database not ready yet, will retry on the next request:', e.code || e.name, e.message),
);

function shutdown() {
  server.close(() => app.locals.db.close().finally(() => process.exit(0)));
  setTimeout(() => process.exit(0), 5000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

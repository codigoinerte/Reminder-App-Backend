/**
 * Punto de entrada del backend.
 *  - Sirve la API REST que consume la app (ver app.ts).
 *  - Arranca el scheduler que envía los recordatorios vía Evolution API.
 */
import { config } from './config.js';
import { createApp } from './app.js';
import { startScheduler } from './scheduler.js';
import { startAiJobs } from './ai/webhook.js';

const app = createApp();

if (config.corsOrigins.length === 0) {
  console.warn('⚠️  CORS_ORIGINS vacío: la API acepta peticiones de cualquier origen web.');
}

// 0.0.0.0 = escucha en todas las interfaces, para que el emulador o un
// teléfono físico (APK) puedan alcanzarlo por la IP LAN del PC.
const server = app.listen(config.port, '0.0.0.0', () => {
  console.log(`🚀 Backend escuchando en el puerto ${config.port}`);
  console.log(`   Local:  http://localhost:${config.port}`);
  console.log(`   Red:    http://<IP-LAN-de-tu-PC>:${config.port}`);
  startScheduler().catch((err) => console.error('[scheduler] no pudo iniciar:', err));
  if (config.ai.enabled) startAiJobs();
});

// Cierre ordenado: `docker stop` envía SIGTERM; dejamos terminar las peticiones en curso
// en vez de esperar los 10 s y recibir SIGKILL.
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    console.log(`[api] ${signal} recibido, cerrando…`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 8000).unref();
  });
}

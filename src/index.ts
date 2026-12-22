/**
 * Punto de entrada del backend.
 *  - Sirve la API REST que consume la app (ver app.ts).
 *  - Arranca el scheduler que envía los recordatorios vía Evolution API.
 */
import { config } from './config.js';
import { createApp } from './app.js';
import { startScheduler } from './scheduler.js';

const app = createApp();

if (config.corsOrigins.length === 0) {
  console.warn('⚠️  CORS_ORIGINS vacío: la API acepta peticiones de cualquier origen web.');
}

// 0.0.0.0 = escucha en todas las interfaces, para que el emulador o un
// teléfono físico (APK) puedan alcanzarlo por la IP LAN del PC.
app.listen(config.port, '0.0.0.0', () => {
  console.log(`🚀 Backend escuchando en el puerto ${config.port}`);
  console.log(`   Local:  http://localhost:${config.port}`);
  console.log(`   Red:    http://<IP-LAN-de-tu-PC>:${config.port}`);
  startScheduler();
});

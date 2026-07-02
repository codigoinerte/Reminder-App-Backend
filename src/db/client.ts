/**
 * Cliente Postgres.
 *
 * Usamos el driver `postgres` (porsager) con su tagged-template `sql` para
 * consultas parametrizadas seguras (evita inyección SQL) y soporte nativo de
 * arrays TEXT[] y transacciones (`sql.begin`).
 *
 * En producción/desarrollo la BD vive DENTRO del docker-compose (servicio
 * `appdb`), alcanzable por la red interna sin SSL. Si la connection string
 * apunta a un host remoto que exige TLS (p. ej. una Neon heredada), se detecta
 * por `sslmode`/`neon.tech` y se activa SSL.
 */
import postgres from 'postgres';
import { config } from '../config.js';

const url = config.databaseUrl;
const needsSsl = /sslmode=require|neon\.tech/i.test(url);

export const sql = postgres(url, {
  ssl: needsSsl ? 'require' : false,
});

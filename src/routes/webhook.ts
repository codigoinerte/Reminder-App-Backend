/**
 * Receptor de eventos de Evolution. Solo debe ser alcanzable desde la red interna de Docker
 * (Apache bloquea /webhook); además exige el secreto propio de cada instancia.
 */
import express, { Router } from 'express';
import { handleEvent } from '../ai/pipeline.js';
import { webhookSecretMatches } from '../ai/secrets.js';

export const webhookRouter = Router();

// Límite propio: un mensaje con miniatura o cita supera los 16 KB del resto de la API.
webhookRouter.post('/evolution', express.json({ limit: '2mb' }), (req, res) => {
  const instance = req.body?.instance;
  if (typeof instance !== 'string' || !webhookSecretMatches(instance, req.headers['x-webhook-secret'])) {
    return res.status(401).json({ error: 'No autorizado' });
  }
  // Se responde ya: la IA puede tardar y Evolution reintentaría el aviso.
  res.status(200).json({ ok: true });
  handleEvent(req.body).catch((err) => console.error('[ai] error en el webhook:', (err as Error)?.name));
});

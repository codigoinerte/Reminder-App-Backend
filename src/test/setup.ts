// Variables mínimas para que config.ts cargue sin un .env real (nada de esto es un secreto).
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL ?? 'postgresql://test:test@localhost:5432/test';
process.env.EVOLUTION_API_KEY = 'clave-de-prueba';
process.env.JWT_SECRET = 'secreto-de-prueba-con-mas-de-32-caracteres-xxxx';

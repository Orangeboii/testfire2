# API RPA TestFire (Vercel + Neon)

Backend del robot Rocketbot `EP2_TestFire` (encolador) y `EP2_Verificador`. Esta carpeta es la raíz del proyecto
`testfire2-vercel-testfire` en Vercel. Cada push a `main` la despliega.

| Endpoint | Uso |
|---|---|
| `GET /api/health` | Comprueba Vercel y la conexión a Neon |
| `POST /api/rpa/corridas` | Guarda o actualiza una corrida (idempotente por `run_id`) |
| `POST /api/rpa/conciliacion` | Guarda transacciones, conciliación y bitácora; detecta duplicados entre corridas |
| `POST /api/rpa/queue` | Cola de trabajo: `enqueue`, `claim`, `sent`, `awaiting`, `complete`, `retry`, `exception` |
| `GET /api/rpa/tablas?tabla=...` | Las 4 tablas de MariaDB con sus mismas columnas: `rpa_corridas`, `conciliacion_transacciones`, `rpa_conciliacion_master`, `rpa_log_pasos` |
| `/` | Panel web (pide el token): corridas, cola y una pestaña por cada tabla de MariaDB |

## Variables de entorno en Vercel
- `DATABASE_URL`: la crea la integración con Neon.
- `RPA_API_SECRET`: token del robot, de al menos 16 caracteres. El robot lo guarda en el Administrador de credenciales
  de Windows.

Las tablas (`db/schema.sql`) se crean solas en la primera llamada. Las tablas de la versión anterior (`rpa_runs`,
`rpa_verification_queue`, `rpa_verificaciones`) no se tocan. El código anterior quedó en la rama `respaldo-api-antigua`.

## Pruebas locales
```
npm install
npm test
```

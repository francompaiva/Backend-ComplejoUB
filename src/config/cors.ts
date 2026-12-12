/**
 * Normaliza un origen HTTP/HTTPS al formato esquema + host + puerto (`URL.origin`).
 * Retorna `null` si está vacío, es `*`, tiene rutas/credenciales o no es HTTP/HTTPS.
 */
export function normalizarOrigen(valor: string): string | null {
    const limpio = valor.trim().replace(/\/$/, '');
    if (!limpio || limpio === '*') return null;

    try {
        const url = new URL(limpio);
        if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
        if (url.pathname !== '/' || url.search || url.hash || url.username || url.password) {
            return null;
        }
        return url.origin;
    } catch {
        return null;
    }
}

/**
 * Parsea `CORS_ORIGIN` (lista separada por comas) en orígenes únicos y válidos.
 */
export function parsearOrigenesCors(raw: string): string[] {
    const origenes = raw
        .split(',')
        .map(normalizarOrigen)
        .filter((o): o is string => o !== null);

    return Array.from(new Set(origenes));
}

/**
 * Evalúa si un `Origin` de navegador está autorizado por la política CORS:
 * - Acepta los orígenes explícitos de `origenesConfigurados`.
 * - Permite `localhost` y `127.0.0.1` únicamente fuera de `production`.
 * - Rechaza cualquier comodín o subdominio `*.vercel.app` no listado explícitamente.
 */
export function esOrigenPermitido(
    origin: string,
    origenesConfigurados: string[],
    nodeEnv: string,
): boolean {
    const origenNormalizado = normalizarOrigen(origin);
    if (!origenNormalizado) return false;

    if (origenesConfigurados.includes(origenNormalizado)) return true;

    if (nodeEnv !== 'production') {
        const { hostname } = new URL(origenNormalizado);
        if (hostname === 'localhost' || hostname === '127.0.0.1') {
            return true;
        }
    }

    return false;
}
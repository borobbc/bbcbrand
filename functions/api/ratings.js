// Retired product ratings. Existing records are retained but no longer accessed.
export const onRequest = () => new Response(null, { status: 410, headers: { 'Cache-Control': 'no-store' } });

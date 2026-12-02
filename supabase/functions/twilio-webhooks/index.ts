// Keep the deployed slug inert, including for late callbacks.
Deno.serve(() => new Response(null, { status: 410 }));

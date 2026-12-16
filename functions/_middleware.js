export async function onRequest(context) {
  const url = new URL(context.request.url);
  if (url.hostname === "girlslami.com" || url.hostname === "www.girlslami.com") {
    url.hostname = "girlsrami.com";
    return Response.redirect(url.toString(), 301);
  }
  return context.next();
}

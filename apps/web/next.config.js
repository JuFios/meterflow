module.exports = {
  reactStrictMode: true,
  // The dashboard shows no images through next/image. Turning the optimizer off takes /_next/image out of service, so
  // the server never fetches or decodes an image a request points it at.
  images: { unoptimized: true },
};

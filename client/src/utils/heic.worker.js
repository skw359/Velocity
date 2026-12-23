import libheif from 'libheif-js/libheif-wasm/libheif.js';
import wasmUrl from 'libheif-js/libheif-wasm/libheif.wasm?url';

async function toJpeg(buffer) {
  const res = await fetch(wasmUrl);
  if (!res.ok) throw new Error(`Failed to fetch the HEIC decoder (${res.status})`);
  const heif = libheif({ wasmBinary: await res.arrayBuffer() }); // starts synchronously
  const images = new heif.HeifDecoder().decode(new Uint8Array(buffer));
  const image = images.find((i) => i.is_primary()) ?? images[0];
  if (!image) throw new Error('No readable image in the HEIC file');

  const pixels = new ImageData(image.get_width(), image.get_height());
  await new Promise((resolve, reject) => {
    image.display(pixels, (done) => (done ? resolve() : reject(new Error('HEIC decoding failed'))));
  });

  const canvas = new OffscreenCanvas(pixels.width, pixels.height);
  canvas.getContext('2d').putImageData(pixels, 0, 0);
  return canvas.convertToBlob({ type: 'image/jpeg', quality: 0.9 });
}

self.onmessage = async ({ data }) => {
  try {
    self.postMessage({ jpeg: await toJpeg(data) });
  } catch (e) {
    self.postMessage({ error: e?.message || String(e) });
  }
};

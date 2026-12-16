/** Browser bundle for `image-upload-e2e.ts`: the real upload-preparation code, on `window`. */
import {
  decodeImageBlob,
  normalizeJpegArrayBuffer,
  paintOverWhite,
  UnpaintedCanvasError,
} from "@bokybot/client";
import { prepareImageUpload } from "../src/chat/prepare-image.ts";

Object.assign(globalThis, {
  imageUpload: {
    decodeImageBlob,
    normalizeJpegArrayBuffer,
    paintOverWhite,
    prepareImageUpload,
    UnpaintedCanvasError,
  },
});

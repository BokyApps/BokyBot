import { LIMITS } from "@bokybot/protocol";
import { useEffect, useState } from "react";

const imageTypes = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);
const inputClass =
  "min-h-11 w-full rounded-card border border-border bg-bg px-3 py-2 text-sm text-fg";

/**
 * The size cap in the words the user reads. Derived from the protocol limit so the
 * message and the bound it describes cannot drift apart.
 */
const maxImageMiB = LIMITS.attachmentBytes / (1024 * 1024);
export const avatarSizeLimit = `${
  Number.isInteger(maxImageMiB) ? maxImageMiB : maxImageMiB.toFixed(1)
} MiB`;

/** U-38's first UI slice: accept only the raster formats already allowed by U-23. */
export function validAvatarImage(file: File): boolean {
  return (
    imageTypes.has(file.type) &&
    file.size > 0 &&
    file.size <= LIMITS.attachmentBytes
  );
}

/** Preview only until the protocol lane provides an owner-scoped asset upload RPC. */
export function AvatarImagePicker({
  onChange,
}: {
  onChange: (file: File | undefined) => void;
}) {
  const [file, setFile] = useState<File>();
  const [error, setError] = useState("");
  const [preview, setPreview] = useState("");

  useEffect(() => {
    if (!file) {
      setPreview("");
      return;
    }
    const url = URL.createObjectURL(file);
    setPreview(url);
    return () => URL.revokeObjectURL(url);
  }, [file]);

  return (
    <fieldset className="flex flex-col gap-2 rounded-card border border-border p-3">
      <legend className="px-1 text-sm font-medium">Image avatar</legend>
      <label className="flex flex-col gap-1 text-sm">
        <span className="text-muted">Choose an image (preview only)</span>
        <input
          aria-label="Choose an image avatar"
          className={inputClass}
          type="file"
          accept={[...imageTypes].join(",")}
          onChange={(event) => {
            const selected = event.currentTarget.files?.[0];
            if (!selected) return;
            if (!validAvatarImage(selected)) {
              event.currentTarget.value = "";
              setFile(undefined);
              onChange(undefined);
              setError(
                `Choose a nonempty PNG, JPEG, WebP or GIF no larger than ${avatarSizeLimit}.`,
              );
              return;
            }
            setError("");
            setFile(selected);
            onChange(selected);
          }}
        />
      </label>
      <p className="text-xs text-muted">
        Saving image avatars will be available when image storage is supported.
      </p>
      {error ? (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      ) : null}
      {preview ? (
        <img
          className="size-16 rounded-full object-cover"
          src={preview}
          alt="Selected avatar preview"
        />
      ) : null}
    </fieldset>
  );
}

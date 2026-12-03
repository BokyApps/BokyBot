# Icons

`icon.png` is a flat placeholder so `tauri.conf.json` resolves during development. Replace it
with the real icons before a release:

```sh
bunx tauri icon path/to/bokybot-source.png
```

That writes the platform set (`icon.ico`, `icon.icns`, the store logos) under this directory.
The signed release bundle is D-12's job (INV-22).

# color-placeholder

Генератор цветных плейсхолдеров-заглушек из фиксированного хеша палитры.

Два компонента:

- **Rust** (`src/lib.rs`) — извлечение взвешенной OKLCH-палитры из RGB-пикселей и упаковка её в байты фиксированной длины.
- **TypeScript** (`src/color-placeholder.ts`) — рендер мягкой размытой сетки из packed-байтов на canvas и подмена `<img>` на реальное изображение после загрузки.

## Формат хеша

`pack_palette` возвращает **2 байта (big-endian) на цвет**: `h:6 | l:5 | c:5`.
При `n` цветах длина всегда ровно `2n` байт — фиксирована и стабильна.

## Rust

```rust
let palette = weighted_palette(&rgb_bytes, 6); // ровно 18 байт (6 × HLC)
let packed = pack_palette(&palette);           // ровно 12 байт
```

```bash
cargo test
```

## JS/TS

Библиотека без зависимостей, минифицированная сборка ~6 KB (3 KB gzip).

```bash
npm install
npm run build   # esbuild -> dist/ (IIFE + CJS) + tsc -> .d.ts
```

### CDN / `<script>`

```html
<script src="https://cdn.jsdelivr.net/npm/color-placeholder/dist/color-placeholder.js"></script>
<script>
  const bytes = new Uint8Array([139, 130, 214, 132, 234, 195, 50, 227, 30, 228, 59, 98]);
  ColorPlaceholder.load(imgEl, "photo.jpg", bytes, { width: 640, height: 360 });
</script>
```

### ESM

```js
import { load, url, render } from "color-placeholder";

load(imgEl, "photo.jpg", bytes);          // placeholder -> реальная картинка
imgEl.src = url(bytes, 480, 320);         // data: URL плейсхолдера
render(canvasEl, bytes);                  // рисует в <canvas>
```

### API

| Функция | Описание |
|---|---|
| `load(img, src, hash, opts?)` | ставит плейсхолдер в `img` и грузит `src`; колбэки `onLoad` / `onError` |
| `url(hash, w, h, opts?)` | `data:` URL PNG-плейсхолдера |
| `render(canvas, hash, opts?)` | рендер в существующий `<canvas>` |
| `parseBytes(hash)` | packed-байты → палитра |
| `seedFromBytes(hash)` | детерминированный seed из хеша |

Опции: `width`, `height`, `softness`, `blur`, `seed`, `maxDim`.

## Демо

```bash
npm run build
python3 -m http.server 8000
# http://localhost:8000/demo.html
```

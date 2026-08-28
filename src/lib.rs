use std::sync::LazyLock;

#[inline(always)]
fn srgb_to_linear(c: f32) -> f32 {
    let c = c / 255.0;
    if c <= 0.04045 {
        c / 12.92
    } else {
        ((c + 0.055) / 1.055).powf(2.4)
    }
}

/// Возвращает (H в градусах [0..360), L [0..1], C [0..~0.33])
#[inline(always)]
fn rgb_to_oklch(r: f32, g: f32, b: f32) -> (f32, f32, f32) {
    let rl = srgb_to_linear(r);
    let gl = srgb_to_linear(g);
    let bl = srgb_to_linear(b);

    let l = 0.4122214708 * rl + 0.5363325363 * gl + 0.0514459929 * bl;
    let m = 0.2119034982 * rl + 0.6806995451 * gl + 0.1073969566 * bl;
    let s = 0.0883024619 * rl + 0.2817188376 * gl + 0.6299787005 * bl;

    let l_ = l.cbrt();
    let m_ = m.cbrt();
    let s_ = s.cbrt();

    let ok_l = 0.2104542553 * l_ + 0.7936177850 * m_ - 0.0040720468 * s_;
    let ok_a = 1.9779984951 * l_ - 2.4285922050 * m_ + 0.4505937099 * s_;
    let ok_b = 0.0259040371 * l_ + 0.7827717662 * m_ - 0.8086757660 * s_;

    let c = (ok_a * ok_a + ok_b * ok_b).sqrt();
    let mut h = ok_b.atan2(ok_a).to_degrees();
    if h < 0.0 {
        h += 360.0;
    }

    (h, ok_l, c)
}

const MAX_C: f32 = 0.4;

static RGB_TO_HLC_LUT: LazyLock<Box<[[u8; 3]; 32 * 32 * 32]>> = LazyLock::new(|| {
    let mut lut = Box::new([[0u8; 3]; 32 * 32 * 32]);
    for r in 0..32u16 {
        for g in 0..32u16 {
            for b in 0..32u16 {
                let rf = (r * 255 / 31) as f32;
                let gf = (g * 255 / 31) as f32;
                let bf = (b * 255 / 31) as f32;

                let (h, l, c) = rgb_to_oklch(rf, gf, bf);

                let h_u8 = (h * 255.0 / 360.0).round().clamp(0.0, 255.0) as u8;
                let l_u8 = (l.clamp(0.0, 1.0) * 255.0).round() as u8;
                let c_u8 = ((c.clamp(0.0, MAX_C) / MAX_C) * 255.0).round() as u8;

                let idx = ((r as usize) << 10) | ((g as usize) << 5) | b as usize;
                lut[idx] = [h_u8, l_u8, c_u8];
            }
        }
    }
    lut
});

#[inline(always)]
fn rgb_to_hlc(r: u8, g: u8, b: u8) -> [u8; 3] {
    let idx = (((r >> 3) as usize) << 10) | (((g >> 3) as usize) << 5) | ((b >> 3) as usize);
    RGB_TO_HLC_LUT[idx]
}

/// «Белизна» пикселя: 255 у чистого белого (L=255, C=0),
/// ~0 у чёрного и у насыщенных цветов.
#[inline(always)]
fn whiteness(l: u8, c: u8) -> u64 {
    let l = l as u64;
    let c = c as u64;
    // l^2 — подчёркиваем именно светлые,
    // (255-c)^2 — давим насыщенные, чтобы яркий, но цветной не считался белым
    (l * l / 255) * ((255 - c) * (255 - c) / 255) / 255
}

/// 0 — старое поведение (белые области невидимы);
/// 1 — белый весит наравне с максимально насыщенным цветом;
/// 2..4 — белый явно доминирует.
const WHITE_BIAS: u64 = 1;

/// Пороги склейки близких цветов — это и есть сжатие выхода:
/// цвет, близкий к уже добавленному, в палитру не попадает.
const MERGE_H: i32 = 10; // ~14° по кругу
const MERGE_L: i32 = 10; // ~0.04 lightness
const MERGE_C: i32 = 10; // ~0.016 chroma

#[inline(always)]
fn hue_dist(a: i32, b: i32) -> i32 {
    let d = (a - b).abs();
    if d > 128 { 256 - d } else { d }
}

#[inline]
fn colors_close(a: [u8; 3], b: [u8; 3]) -> bool {
    hue_dist(a[0] as i32, b[0] as i32) <= MERGE_H
        && (a[1] as i32 - b[1] as i32).abs() <= MERGE_L
        && (a[2] as i32 - b[2] as i32).abs() <= MERGE_C
}

#[inline]
fn gap(a: [u8; 3], b: [u8; 3]) -> i32 {
    hue_dist(a[0] as i32, b[0] as i32) * 2
        + (a[1] as i32 - b[1] as i32).abs()
        + (a[2] as i32 - b[2] as i32).abs()
}

/// Середина по короткой дуге оттенка + средние l/c.
#[inline]
fn midpoint(a: [u8; 3], b: [u8; 3]) -> [u8; 3] {
    let d = (b[0] as i32 - a[0] as i32).rem_euclid(256);
    let h = if d <= 128 {
        a[0] as i32 + d / 2
    } else {
        a[0] as i32 - (256 - d) / 2
    }
    .rem_euclid(256);
    [
        h as u8,
        ((a[1] as i32 + b[1] as i32) / 2) as u8,
        ((a[2] as i32 + b[2] as i32) / 2) as u8,
    ]
}

/// Гарантирует ровно n цветов: близкие склеиваются, а недостающие слоты
/// заполняются серединами самых больших промежутков круга.
fn to_fixed(candidates: &[[u8; 3]], n: usize) -> Vec<u8> {
    let mut out: Vec<[u8; 3]> = Vec::with_capacity(n);
    for &p in candidates {
        if !out.iter().any(|e| colors_close(*e, p)) {
            out.push(p);
        }
    }
    if out.is_empty() {
        out.push([0, 0, 0]);
    }
    while out.len() < n {
        let mut best = 0usize;
        let mut best_gap = -1i32;
        for i in 0..out.len() {
            let g = gap(out[i], out[(i + 1) % out.len()]);
            if g > best_gap {
                best_gap = g;
                best = i;
            }
        }
        let m = midpoint(out[best], out[(best + 1) % out.len()]);
        out.insert(best + 1, m);
    }
    out.truncate(n);
    out.into_iter().flatten().collect()
}

pub fn weighted_palette(rgb: &[u8], n: usize) -> Vec<u8> {
    if rgb.is_empty() || n == 0 {
        return Vec::new();
    }
    debug_assert_eq!(rgb.len() % 3, 0);

    // вес бина = Σ (chroma + WHITE_BIAS * whiteness) его пикселей
    let mut weight = [0u64; 256];
    let mut sum_h = [0u64; 256];
    let mut sum_l = [0u64; 256];
    let mut sum_c = [0u64; 256];

    for pixel in rgb.chunks_exact(3) {
        let [h, l, c] = rgb_to_hlc(pixel[0], pixel[1], pixel[2]);
        let w = c as u64 + WHITE_BIAS * whiteness(l, c);
        if w == 0 {
            continue; // чистый чёрный — нулевой вес, ни на что не влияет
        }
        let h = h as usize;
        weight[h] += w;
        sum_h[h] += h as u64 * w;
        sum_l[h] += l as u64 * w;
        sum_c[h] += c as u64 * w;
    }

    let total_weight: u64 = weight.iter().sum();

    // нулевой вес при наличии пикселей — только если картинка целиком чёрная
    if total_weight == 0 {
        return vec![0; n * 3];
    }

    // ротация: режем от самого пустого окна, как и раньше
    let rotate = {
        let window = 4usize;
        let mut best_idx = 0usize;
        let mut best_val = u64::MAX;
        for start in 0..256 {
            let acc: u64 = (0..window).map(|k| weight[(start + k) % 256]).sum();
            if acc < best_val {
                best_val = acc;
                best_idx = start;
            }
        }
        best_idx
    };

    let mut candidates = Vec::with_capacity(n * 3);

    for i in 0..n {
        let wstart = (i as u64 * total_weight) / n as u64;
        let wend = ((i as u64 + 1) * total_weight) / n as u64;
        if wstart == wend {
            continue;
        }

        let (mut acc_h, mut acc_l, mut acc_c, mut taken) = (0u64, 0u64, 0u64, 0u64);
        let mut cumulative = 0u64;

        for k in 0..256 {
            let bin = (rotate + k) % 256;
            let w = weight[bin];
            if w == 0 {
                continue;
            }
            let next = cumulative + w;
            let from = wstart.saturating_sub(cumulative);
            let to = wend.min(next).saturating_sub(cumulative);
            let amount = to.saturating_sub(from);

            if amount > 0 {
                // средние внутри бина взвешены тем же весом (chroma + белизна),
                // поэтому представитель среза тянется в светлую сторону
                acc_h += (sum_h[bin] as u128 * amount as u128 / w as u128) as u64;
                acc_l += (sum_l[bin] as u128 * amount as u128 / w as u128) as u64;
                acc_c += (sum_c[bin] as u128 * amount as u128 / w as u128) as u64;
                taken += amount;
            }
            cumulative = next;
            if cumulative >= wend {
                break;
            }
        }

        if taken > 0 {
            let half = taken / 2;
            let h = ((acc_h + half) / taken) as u8;
            let l = ((acc_l + half) / taken) as u8;
            let c = ((acc_c + half) / taken) as u8;
            candidates.push([h, l, c]);
        }
    }

    to_fixed(&candidates, n)
}

/// Опционально: упаковка каждого цвета в 2 байта вместо трёх (h:6 | l:5 | c:5).
/// Декод: h = ((v >> 10) & 63) << 2, l = ((v >> 5) & 31) << 3, c = (v & 31) << 3
pub fn pack_palette(palette: &[u8]) -> Vec<u8> {
    palette
        .chunks_exact(3)
        .flat_map(|hlc| {
            let v = (((hlc[0] as u16) >> 2) << 10)
                | (((hlc[1] as u16) >> 3) << 5)
                | ((hlc[2] as u16) >> 3);
            v.to_be_bytes()
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn grad_img() -> Vec<u8> {
        (0..64u32)
            .flat_map(|y| (0..64u32).map(move |x| (x * 4) as u8 ^ (y * 4) as u8))
            .flat_map(|v| [v, v / 2, 255 - v])
            .collect()
    }

    #[test]
    fn fixed_size_various_n() {
        let img = grad_img();
        for n in 1..=12usize {
            assert_eq!(weighted_palette(&img, n).len(), n * 3, "n={n}");
        }
    }

    #[test]
    fn black_image_fixed_size() {
        assert_eq!(weighted_palette(&[0u8; 300], 5), vec![0u8; 15]);
    }

    #[test]
    fn monochrome_image_fixed_size() {
        let mut img = vec![120u8; 3 * 1000];
        img.truncate(3 * 1000);
        assert_eq!(weighted_palette(&img, 4).len(), 12);
    }

    #[test]
    fn packed_size_is_2n() {
        let img = grad_img();
        for n in 1..=8usize {
            assert_eq!(pack_palette(&weighted_palette(&img, n)).len(), n * 2);
        }
    }
}

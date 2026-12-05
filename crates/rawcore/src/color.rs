//! Color science: camera RGB -> XYZ(D50) -> Bradford D50->D65 -> linear Rec.2020.
//!
//! The camera matrices shipped in RAW metadata (DNG ColorMatrix / dcraw-derived
//! tables) map XYZ to camera RGB. Per the contract, we invert them after
//! normalizing each row so that the white point maps to (1,1,1) in camera space;
//! the inverse then maps the white-balanced neutral back onto the white point.

/// ICC/D50 white point (Lindbloom reference values).
pub const WHITE_D50: [f64; 3] = [0.96422, 1.0, 0.82521];

/// D65 white point (used only in tests as an invariant check).
#[allow(dead_code)]
pub const WHITE_D65: [f64; 3] = [0.95047, 1.0, 1.08883];

/// Bradford chromatic adaptation D50 -> D65 (Lindbloom).
pub const BRADFORD_D50_TO_D65: [[f64; 3]; 3] = [
    [0.9555766, -0.0230393, 0.0631636],
    [-0.0282895, 1.0099416, 0.0210077],
    [0.0122982, -0.0204830, 1.3299098],
];

/// XYZ(D65) -> linear Rec.2020 (ITU-R BT.2020 primaries, D65 white).
pub const REC2020_FROM_XYZ_D65: [[f64; 3]; 3] = [
    [1.7166511880, -0.3556707838, -0.2533662814],
    [-0.6666843518, 1.6164812366, 0.0157685458],
    [0.0176398574, -0.0427706133, 0.9421031212],
];

pub fn mat_mul(a: &[[f64; 3]; 3], b: &[[f64; 3]; 3]) -> [[f64; 3]; 3] {
    let mut out = [[0.0; 3]; 3];
    for (i, row) in out.iter_mut().enumerate() {
        for (j, v) in row.iter_mut().enumerate() {
            *v = a[i][0] * b[0][j] + a[i][1] * b[1][j] + a[i][2] * b[2][j];
        }
    }
    out
}

pub fn mat_invert(m: &[[f64; 3]; 3]) -> Option<[[f64; 3]; 3]> {
    let det = m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1])
        - m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0])
        + m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0]);
    if det.abs() < 1e-12 {
        return None;
    }
    let inv_det = 1.0 / det;
    let mut out = [[0.0; 3]; 3];
    out[0][0] = (m[1][1] * m[2][2] - m[1][2] * m[2][1]) * inv_det;
    out[0][1] = (m[0][2] * m[2][1] - m[0][1] * m[2][2]) * inv_det;
    out[0][2] = (m[0][1] * m[1][2] - m[0][2] * m[1][1]) * inv_det;
    out[1][0] = (m[1][2] * m[2][0] - m[1][0] * m[2][2]) * inv_det;
    out[1][1] = (m[0][0] * m[2][2] - m[0][2] * m[2][0]) * inv_det;
    out[1][2] = (m[0][2] * m[1][0] - m[0][0] * m[1][2]) * inv_det;
    out[2][0] = (m[1][0] * m[2][1] - m[1][1] * m[2][0]) * inv_det;
    out[2][1] = (m[0][1] * m[2][0] - m[0][0] * m[2][1]) * inv_det;
    out[2][2] = (m[0][0] * m[1][1] - m[0][1] * m[1][0]) * inv_det;
    Some(out)
}

/// Build the combined 3x3 camera-RGB -> linear Rec.2020(D65) matrix from an
/// XYZ(D50) -> camera matrix. Returns identity when the input is singular so a
/// broken metadata matrix degrades gracefully instead of failing the decode.
pub fn cam_to_rec2020(xyz2cam: [[f32; 3]; 3]) -> [[f32; 3]; 3] {
    let mut m = [[0.0f64; 3]; 3];
    for i in 0..3 {
        for j in 0..3 {
            m[i][j] = xyz2cam[i][j] as f64;
        }
    }
    // Normalize rows: the white point must map to (1,1,1) in camera space, so
    // that the inverse maps the WB'd neutral (1,1,1) exactly onto the white point.
    for row in &mut m {
        let s = row[0] * WHITE_D50[0] + row[1] * WHITE_D50[1] + row[2] * WHITE_D50[2];
        if s.abs() > 1e-9 {
            for v in row.iter_mut() {
                *v /= s;
            }
        }
    }
    let cam2xyz = match mat_invert(&m) {
        Some(inv) => inv,
        None => return [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]],
    };
    let mut combined = mat_mul(
        &REC2020_FROM_XYZ_D65,
        &mat_mul(&BRADFORD_D50_TO_D65, &cam2xyz),
    );
    // White-point-preserving cleanup: the published Bradford / Rec.2020
    // constants are rounded, leaving ~1e-3 residual on neutral. Scale each row
    // so the WB'd neutral (1,1,1) maps exactly to (1,1,1).
    for row in &mut combined {
        let s = row[0] + row[1] + row[2];
        if s.abs() > 1e-9 {
            for v in row.iter_mut() {
                *v /= s;
            }
        }
    }
    let mut out = [[0.0f32; 3]; 3];
    for i in 0..3 {
        for j in 0..3 {
            out[i][j] = combined[i][j] as f32;
        }
    }
    out
}

/// Apply a 3x3 matrix to every RGBA pixel in place (alpha untouched).
/// Negative results are clipped to 0; values above 1 are kept (highlights may
/// legitimately exceed 1 after the gamut rotation and are handled downstream).
pub fn apply_matrix_rgba(pixels: &mut [f32], m: &[[f32; 3]; 3]) {
    let m00 = m[0][0];
    let m01 = m[0][1];
    let m02 = m[0][2];
    let m10 = m[1][0];
    let m11 = m[1][1];
    let m12 = m[1][2];
    let m20 = m[2][0];
    let m21 = m[2][1];
    let m22 = m[2][2];
    for px in pixels.chunks_exact_mut(4) {
        let (r, g, b) = (px[0], px[1], px[2]);
        px[0] = (m00 * r + m01 * g + m02 * b).max(0.0);
        px[1] = (m10 * r + m11 * g + m12 * b).max(0.0);
        px[2] = (m20 * r + m21 * g + m22 * b).max(0.0);
    }
}

#[cfg(test)]
#[allow(clippy::needless_range_loop)] // indices double as assertion labels
mod tests {
    use super::*;

    fn dot(row: &[f64; 3], v: &[f64; 3]) -> f64 {
        row[0] * v[0] + row[1] * v[1] + row[2] * v[2]
    }

    #[test]
    fn invert_roundtrip() {
        let m = [[0.4, 0.3, 0.2], [0.1, 0.9, 0.05], [0.02, 0.1, 1.1]];
        let inv = mat_invert(&m).unwrap();
        let id = mat_mul(&m, &inv);
        for (i, row) in id.iter().enumerate() {
            for (j, v) in row.iter().enumerate() {
                let expect = if i == j { 1.0 } else { 0.0 };
                assert!((v - expect).abs() < 1e-12, "id[{i}][{j}] = {v}");
            }
        }
    }

    #[test]
    fn bradford_maps_d50_white_to_d65() {
        let out = [
            dot(&BRADFORD_D50_TO_D65[0], &WHITE_D50),
            dot(&BRADFORD_D50_TO_D65[1], &WHITE_D50),
            dot(&BRADFORD_D50_TO_D65[2], &WHITE_D50),
        ];
        for i in 0..3 {
            assert!(
                (out[i] - WHITE_D65[i]).abs() < 2e-3,
                "channel {i}: {} vs {}",
                out[i],
                WHITE_D65[i]
            );
        }
    }

    #[test]
    fn rec2020_matrix_maps_d65_white_to_unity() {
        for i in 0..3 {
            let v = dot(&REC2020_FROM_XYZ_D65[i], &WHITE_D65);
            assert!((v - 1.0).abs() < 2e-3, "channel {i}: {v}");
        }
    }

    #[test]
    fn combined_matrix_preserves_neutral() {
        // Canon EOS 5D Mark II ColorMatrix (dcraw, XYZ->cam, /10000).
        let xyz2cam = [
            [0.4716, 0.0603, -0.0830],
            [-0.7798, 1.5474, 0.2480],
            [-0.1496, 0.1937, 0.6651],
        ];
        let m = cam_to_rec2020(xyz2cam);
        // WB'd neutral is (1,1,1) in camera space; it must stay neutral at unity.
        for i in 0..3 {
            let v = m[i][0] + m[i][1] + m[i][2];
            assert!((v - 1.0).abs() < 1e-6, "row {i} sums to {v}");
        }
        // The matrix must be a genuine gamut rotation, not a near-identity.
        assert!(
            (m[0][0] - 1.0).abs() > 0.05,
            "suspiciously identity-like matrix"
        );
    }

    #[test]
    fn singular_matrix_degrades_to_identity() {
        let singular = [[1.0, 2.0, 3.0], [2.0, 4.0, 6.0], [0.5, 1.0, 1.5]];
        let m = cam_to_rec2020(singular);
        for i in 0..3 {
            for j in 0..3 {
                let expect = if i == j { 1.0 } else { 0.0 };
                assert!((m[i][j] - expect).abs() < 1e-6);
            }
        }
    }

    #[test]
    fn apply_matrix_clips_negatives() {
        let m = [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, -1.0]];
        let mut px = vec![0.5, 0.25, 0.75, 1.0];
        apply_matrix_rgba(&mut px, &m);
        assert_eq!(px, vec![0.5, 0.25, 0.0, 1.0]);
    }
}

//! A MeshCore node's telemetry: Cayenne LPP, a run of (channel, type, value) readings. Channel 1
//! is the node itself (its battery voltage first); sensors follow. Only the types MeshCore's
//! sensors send are read; reading stops at one it doesn't know (its size isn't known either).

use serde::Serialize;

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Reading {
    pub channel: u8,
    /// "voltage", "temperature", "humidity", "pressure", "location" …
    pub kind: &'static str,
    /// The value as shown, with its unit ("4.12 V", "21.5 °C", "52.37000, 4.89000").
    pub value: String,
    /// For a location: latitude and longitude.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub position: Option<(f64, f64)>,
}

fn be(bytes: &[u8]) -> u32 {
    bytes.iter().fold(0u32, |n, b| (n << 8) | *b as u32)
}

/// A big-endian number of `bytes.len()` bytes, signed.
fn signed(bytes: &[u8]) -> i32 {
    let bits = bytes.len() as u32 * 8;
    let n = be(bytes);
    if bits < 32 && n & (1 << (bits - 1)) != 0 { (n | (!0u32 << bits)) as i32 } else { n as i32 }
}

pub fn parse(data: &[u8]) -> Vec<Reading> {
    let mut out = vec![];
    let mut i = 0;
    while i + 2 <= data.len() {
        let (channel, kind) = (data[i], data[i + 1]);
        let (size, name): (usize, &'static str) = match kind {
            0 => (1, "digital input"),
            1 => (1, "digital output"),
            2 => (2, "analog input"),
            3 => (2, "analog output"),
            101 => (2, "illuminance"),
            102 => (1, "presence"),
            103 => (2, "temperature"),
            104 => (1, "humidity"),
            113 => (6, "accelerometer"),
            115 => (2, "pressure"),
            116 => (2, "voltage"),
            117 => (2, "current"),
            118 => (4, "frequency"),
            120 => (1, "percentage"),
            121 => (2, "altitude"),
            125 => (2, "concentration"),
            128 => (2, "power"),
            130 => (4, "distance"),
            131 => (4, "energy"),
            132 => (2, "direction"),
            134 => (6, "gyrometer"),
            136 => (9, "location"),
            142 => (1, "switch"),
            _ => break,
        };
        let Some(v) = data.get(i + 2..i + 2 + size) else { break };
        let mut position = None;
        let value = match kind {
            0 | 1 | 102 | 142 => be(v).to_string(),
            2 | 3 => format!("{:.2}", signed(v) as f64 / 100.0),
            101 => format!("{} lx", be(v)),
            103 => format!("{:.1} °C", signed(v) as f64 / 10.0),
            104 => format!("{:.1} %", be(v) as f64 / 2.0),
            115 => format!("{:.1} hPa", be(v) as f64 / 10.0),
            116 => format!("{:.2} V", be(v) as f64 / 100.0),
            117 => format!("{:.3} A", be(v) as f64 / 1000.0),
            118 => format!("{} Hz", be(v)),
            120 => format!("{} %", be(v)),
            121 => format!("{} m", signed(v)),
            125 => format!("{} ppm", be(v)),
            128 => format!("{} W", be(v)),
            130 => format!("{:.3} m", be(v) as f64 / 1000.0),
            131 => format!("{:.3} kWh", be(v) as f64 / 1000.0),
            132 => format!("{}°", be(v)),
            136 => {
                let (lat, lon) = (signed(&v[0..3]) as f64 / 10_000.0, signed(&v[3..6]) as f64 / 10_000.0);
                position = Some((lat, lon));
                format!("{lat:.4}, {lon:.4} ({:.1} m)", signed(&v[6..9]) as f64 / 100.0)
            }
            _ => {
                let axes: Vec<String> = v.chunks(2).map(|c| format!("{:.3}", signed(c) as f64 / 1000.0)).collect();
                axes.join(", ")
            }
        };
        out.push(Reading { channel, kind: name, value, position });
        i += 2 + size;
    }
    out
}

/// A location among the readings.
pub fn location(readings: &[Reading]) -> Option<(f64, f64)> {
    readings.iter().find_map(|r| r.position)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_what_meshcore_sends() {
        // Voltage 4.12 V on channel 1, temperature -1.5 °C and humidity 52 % on channel 2.
        let data = [1, 116, 0x01, 0x9c, 2, 103, 0xff, 0xf1, 2, 104, 104];
        let r = parse(&data);
        assert_eq!(r.iter().map(|r| r.value.as_str()).collect::<Vec<_>>(), ["4.12 V", "-1.5 °C", "52.0 %"]);
        assert_eq!(r[0].channel, 1);
        // A location: 52.3700, 4.8900, 10 m.
        let lat = (523_700i32).to_be_bytes();
        let lon = (48_900i32).to_be_bytes();
        let alt = (1000i32).to_be_bytes();
        let mut gps = vec![1, 136];
        gps.extend_from_slice(&lat[1..]);
        gps.extend_from_slice(&lon[1..]);
        gps.extend_from_slice(&alt[1..]);
        let r = parse(&gps);
        assert_eq!(location(&r), Some((52.37, 4.89)));
        // An unknown type ends the readings; a cut-off value is left out.
        assert_eq!(parse(&[1, 250, 1, 2]).len(), 0);
        assert_eq!(parse(&[1, 116, 1]).len(), 0);
    }
}

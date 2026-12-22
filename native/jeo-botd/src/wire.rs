use std::io::{self, Read, Write};

use serde::de::DeserializeOwned;
use serde::Serialize;

pub const PROTOCOL_VERSION: &str = "jeo-botd-v1";
pub const MAX_FRAME_BYTES: usize = 16 * 1024 * 1024;
pub const KIND_CMD_JSON: u8 = 0x01;
pub const KIND_EVT_JSON: u8 = 0x81;
pub const KIND_EVT_DATA: u8 = 0x82;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Frame {
    pub kind: u8,
    pub payload: Vec<u8>,
}

/// Read one length-prefixed frame `[u32 BE len][u8 kind][payload]`.
///
/// `len` is the byte length of `[kind][payload]`, so valid frames have
/// `1 <= len <= MAX_FRAME_BYTES`. Returns `Ok(None)` on clean EOF at a frame
/// boundary.
pub fn read_frame<R: Read>(reader: &mut R) -> io::Result<Option<Frame>> {
    let mut len_buf = [0u8; 4];
    let mut read_so_far = 0usize;
    while read_so_far < 4 {
        match reader.read(&mut len_buf[read_so_far..]) {
            Ok(0) if read_so_far == 0 => return Ok(None),
            Ok(0) => {
                return Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "truncated frame length prefix",
                ));
            }
            Ok(n) => read_so_far += n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        }
    }

    let body_len = u32::from_be_bytes(len_buf) as usize;
    if body_len == 0 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "invalid zero-length frame",
        ));
    }
    if body_len > MAX_FRAME_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("frame length {body_len} exceeds limit {MAX_FRAME_BYTES}"),
        ));
    }

    let mut kind_byte = [0u8; 1];
    reader.read_exact(&mut kind_byte)?;

    let payload_len = body_len - 1;
    let mut payload = vec![0u8; payload_len];
    if payload_len > 0 {
        reader.read_exact(&mut payload)?;
    }

    Ok(Some(Frame {
        kind: kind_byte[0],
        payload,
    }))
}

/// Encode a frame into a single contiguous buffer so writers can send it atomically.
pub fn encode_frame(kind: u8, payload: &[u8]) -> io::Result<Vec<u8>> {
    let body_len = payload
        .len()
        .checked_add(1)
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "frame payload overflow"))?;
    if body_len > MAX_FRAME_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("frame length {body_len} exceeds limit {MAX_FRAME_BYTES}"),
        ));
    }

    let mut buf = Vec::with_capacity(4 + body_len);
    buf.extend_from_slice(&(body_len as u32).to_be_bytes());
    buf.push(kind);
    buf.extend_from_slice(payload);
    Ok(buf)
}

/// Write one length-prefixed frame `[u32 BE len][u8 kind][payload]`.
pub fn write_frame<W: Write>(writer: &mut W, kind: u8, payload: &[u8]) -> io::Result<()> {
    let buf = encode_frame(kind, payload)?;
    writer.write_all(&buf)?;
    writer.flush()
}

pub fn write_json_frame<W: Write, T: Serialize>(
    writer: &mut W,
    kind: u8,
    value: &T,
) -> io::Result<()> {
    let payload = serde_json::to_vec(value)
        .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e.to_string()))?;
    write_frame(writer, kind, &payload)
}

pub fn read_json_frame<R: Read, T: DeserializeOwned>(
    reader: &mut R,
    expected_kind: u8,
) -> io::Result<Option<T>> {
    let Some(frame) = read_frame(reader)? else {
        return Ok(None);
    };
    if frame.kind != expected_kind {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!(
                "unexpected frame kind 0x{:02x}, expected 0x{:02x}",
                frame.kind, expected_kind
            ),
        ));
    }
    let value = serde_json::from_slice(&frame.payload)
        .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e.to_string()))?;
    Ok(Some(value))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    #[test]
    fn round_trip_frame() {
        let mut buf = Vec::new();
        write_frame(&mut buf, KIND_CMD_JSON, br#"{"hello":1}"#).unwrap();
        let mut cur = Cursor::new(buf);
        let frame = read_frame(&mut cur).unwrap().unwrap();
        assert_eq!(frame.kind, KIND_CMD_JSON);
        assert_eq!(frame.payload, br#"{"hello":1}"#);
        assert!(read_frame(&mut cur).unwrap().is_none());
    }

    #[test]
    fn rejects_oversize_and_zero() {
        let mut zero = Cursor::new(0u32.to_be_bytes());
        assert_eq!(
            read_frame(&mut zero).unwrap_err().kind(),
            io::ErrorKind::InvalidData
        );

        let too_big = ((MAX_FRAME_BYTES + 1) as u32).to_be_bytes();
        let mut big = Cursor::new(too_big);
        assert_eq!(
            read_frame(&mut big).unwrap_err().kind(),
            io::ErrorKind::InvalidData
        );

        let oversized_payload = vec![0u8; MAX_FRAME_BYTES];
        assert!(encode_frame(KIND_EVT_DATA, &oversized_payload).is_err());
    }
}

//! PCM16 stereo timeline mixer. Identical chunk/gain policy to the Python reference.
use std::collections::BTreeMap;
use std::env;
use std::fs::File;
use std::io::{self, BufReader, BufWriter, Read, Write};
use std::path::Path;

const RATE: u64 = 48_000;
const CHUNK: u64 = RATE;
const MAX_FRAMES: u64 = (u32::MAX as u64 - 36) / 4;

struct Clip {
    first: u64,
    samples: Vec<i16>,
}

fn invalid(message: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}

fn read_u64(reader: &mut impl Read) -> io::Result<u64> {
    let mut bytes = [0; 8];
    reader.read_exact(&mut bytes)?;
    Ok(u64::from_le_bytes(bytes))
}

fn parse(reader: &mut impl Read, size: u64) -> io::Result<(u64, Vec<Clip>)> {
    let mut magic = [0; 8];
    reader.read_exact(&mut magic)?;
    if &magic != b"STMX0001" {
        return Err(invalid("invalid mixer format"));
    }
    let frames = read_u64(reader)?;
    let count = read_u64(reader)?;
    if frames == 0 || frames > MAX_FRAMES || count > size.saturating_sub(24) / 16 {
        return Err(invalid("invalid timeline dimensions"));
    }
    let mut remaining = size.saturating_sub(24);
    let mut clips = Vec::new();
    for _ in 0..count {
        if remaining < 16 {
            return Err(invalid("truncated clip header"));
        }
        let first = read_u64(reader)?;
        let length = read_u64(reader)?;
        remaining -= 16;
        if length > remaining / 2 {
            return Err(invalid("truncated clip samples"));
        }
        let mut samples = Vec::new();
        samples.try_reserve_exact(length as usize).map_err(|_| invalid("clip too large"))?;
        let mut bytes = [0; 2];
        for _ in 0..length {
            reader.read_exact(&mut bytes)?;
            samples.push(i16::from_le_bytes(bytes));
        }
        remaining -= length * 2;
        clips.push(Clip { first, samples });
    }
    if remaining != 0 {
        return Err(invalid("unexpected trailing bytes"));
    }
    Ok((frames, clips))
}

fn write_header(output: &mut impl Write, frames: u64) -> io::Result<()> {
    let data = (frames * 4) as u32;
    output.write_all(b"RIFF")?;
    output.write_all(&(data + 36).to_le_bytes())?;
    output.write_all(b"WAVEfmt ")?;
    output.write_all(&16u32.to_le_bytes())?;
    output.write_all(&1u16.to_le_bytes())?;
    output.write_all(&2u16.to_le_bytes())?;
    output.write_all(&(RATE as u32).to_le_bytes())?;
    output.write_all(&((RATE * 4) as u32).to_le_bytes())?;
    output.write_all(&4u16.to_le_bytes())?;
    output.write_all(&16u16.to_le_bytes())?;
    output.write_all(b"data")?;
    output.write_all(&data.to_le_bytes())
}

fn mix(output: &mut impl Write, frames: u64, clips: &[Clip]) -> io::Result<()> {
    if frames == 0 || frames > MAX_FRAMES {
        return Err(invalid("invalid WAV size"));
    }
    let mut by_chunk: BTreeMap<u64, Vec<usize>> = BTreeMap::new();
    for (index, clip) in clips.iter().enumerate() {
        let last = frames.min(clip.first.saturating_add(clip.samples.len() as u64));
        if last > clip.first {
            for chunk in clip.first / CHUNK..=(last - 1) / CHUNK {
                by_chunk.entry(chunk).or_default().push(index);
            }
        }
    }
    write_header(output, frames)?;
    let mut mixed = vec![0i64; CHUNK as usize];
    let mut bytes = vec![0u8; (CHUNK * 4) as usize];
    for offset in (0..frames).step_by(CHUNK as usize) {
        let count = CHUNK.min(frames - offset) as usize;
        let block = &mut bytes[..count * 4];
        if let Some(entries) = by_chunk.get(&(offset / CHUNK)) {
            mixed[..count].fill(0);
            for &index in entries {
                let clip = &clips[index];
                let left = offset.max(clip.first);
                let right = (offset + count as u64)
                    .min(clip.first.saturating_add(clip.samples.len() as u64));
                for frame in left..right {
                    mixed[(frame - offset) as usize] +=
                        i64::from(clip.samples[(frame - clip.first) as usize]);
                }
            }
            let gain = (0.82 / entries.len() as f64).min(1.0);
            for (sample, stereo) in mixed[..count].iter().zip(block.chunks_exact_mut(4)) {
                let value = ((*sample as f64 * gain).round_ties_even()
                    .clamp(-32768.0, 32767.0) as i16).to_le_bytes();
                stereo[..2].copy_from_slice(&value);
                stereo[2..].copy_from_slice(&value);
            }
        } else {
            block.fill(0);
        }
        output.write_all(block)?;
    }
    Ok(())
}

fn run(input: &Path, output: &Path) -> io::Result<()> {
    let file = File::open(input)?;
    let size = file.metadata()?.len();
    let (frames, clips) = parse(&mut BufReader::new(file), size)?;
    let mut writer = BufWriter::new(File::create(output)?);
    mix(&mut writer, frames, &clips)?;
    writer.flush()
}

fn main() {
    let args: Vec<_> = env::args_os().collect();
    if args.len() != 3 {
        eprintln!("usage: studio-audio-mixer INPUT OUTPUT");
        std::process::exit(2);
    }
    if let Err(error) = run(Path::new(&args[1]), Path::new(&args[2])) {
        eprintln!("{error}");
        std::process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn overlap_and_silence() {
        let clips = vec![Clip { first: 1, samples: vec![1000, -1000] },
                         Clip { first: 2, samples: vec![2000] }];
        let mut out = Vec::new();
        mix(&mut out, 4, &clips).unwrap();
        let samples: Vec<_> = out[44..].chunks_exact(2)
            .map(|b| i16::from_le_bytes([b[0], b[1]])).collect();
        assert_eq!(samples, vec![0, 0, 410, 410, 410, 410, 0, 0]);
    }

    #[test]
    fn chunk_boundary_and_truncation() {
        let clips = vec![Clip { first: CHUNK - 1, samples: vec![1000, 1000, 1000] }];
        let mut out = Vec::new();
        mix(&mut out, CHUNK + 1, &clips).unwrap();
        assert_eq!(out.len(), 44 + (CHUNK as usize + 1) * 4);
        assert_eq!(&out[out.len()-4..], &[52, 3, 52, 3]);
    }

    #[test]
    fn rejects_truncated_input() {
        let mut data = b"STMX0001".to_vec();
        data.extend_from_slice(&5u64.to_le_bytes());
        data.extend_from_slice(&1u64.to_le_bytes());
        data.extend_from_slice(&0u64.to_le_bytes());
        data.extend_from_slice(&3u64.to_le_bytes());
        let size = data.len() as u64;
        assert!(parse(&mut data.as_slice(), size).is_err());
    }
}

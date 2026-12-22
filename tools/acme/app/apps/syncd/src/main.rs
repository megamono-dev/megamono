//! A small daemon the Mac app talks to over a local socket.

use std::io::{self, BufRead, BufReader, Write};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::PathBuf;
use std::{env, fs};

/// `ACME_SYNCD_SOCKET`, or `acme-syncd.sock` in your temporary folder.
fn socket_path() -> PathBuf {
    env::var_os("ACME_SYNCD_SOCKET")
        .map(PathBuf::from)
        .unwrap_or_else(|| env::temp_dir().join("acme-syncd.sock"))
}

fn answer(stream: UnixStream) -> io::Result<()> {
    let mut request = String::new();
    BufReader::new(&stream).read_line(&mut request)?;
    writeln!(&stream, "{}", acme_sync_core::reply(&request))
}

fn main() -> io::Result<()> {
    let path = socket_path();
    // A daemon that was killed leaves its socket file behind.
    if path.exists() && UnixStream::connect(&path).is_err() {
        fs::remove_file(&path)?;
    }
    let listener = UnixListener::bind(&path)?;
    println!("syncd is listening on {}", path.display());
    for stream in listener.incoming() {
        if let Err(error) = stream.and_then(answer) {
            eprintln!("syncd: {error}");
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn answers_over_a_socket() -> io::Result<()> {
        let (mut client, server) = UnixStream::pair()?;
        client.write_all(b"status\n")?;
        answer(server)?;
        let mut line = String::new();
        BufReader::new(client).read_line(&mut line)?;
        assert_eq!(line, "{\"service\":\"syncd\",\"status\":\"ok\"}\n");
        Ok(())
    }
}

//! The messages syncd understands, one line each way.

/// Answer one request with one line of JSON.
pub fn reply(request: &str) -> &'static str {
    match request.trim() {
        "status" => r#"{"service":"syncd","status":"ok"}"#,
        _ => r#"{"service":"syncd","status":"unknown request"}"#,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn answers_status() {
        assert_eq!(reply("status\n"), r#"{"service":"syncd","status":"ok"}"#);
    }

    #[test]
    fn answers_anything_else() {
        assert!(reply("restart").contains("unknown request"));
    }
}

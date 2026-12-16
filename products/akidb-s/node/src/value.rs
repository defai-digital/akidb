//! Conversion between JavaScript values and `turso::Value`.

use crate::error::{Failure, INTEGER_RANGE, INVALID_ARGUMENT};
use akidb_s::turso::{params::Params, Row, Value};
use napi::bindgen_prelude::{BigInt, Buffer, Either3, Either5, Null, Uint8Array};

pub(crate) type JsParam = Either5<Null, f64, BigInt, String, Uint8Array>;
pub(crate) type JsCell = Either5<Null, f64, BigInt, String, Buffer>;
pub(crate) type JsRowid = Either3<Null, f64, BigInt>;

/// Largest integer a JavaScript number represents exactly: 2^53 - 1.
const MAX_SAFE: i64 = 9_007_199_254_740_991;

fn invalid(message: &str) -> Failure {
    Failure::new(INVALID_ARGUMENT, message)
}

fn integer(value: &BigInt) -> Option<i64> {
    let magnitude = match value.words.as_slice() {
        [] => 0,
        [word] => *word,
        [word, rest @ ..] if rest.iter().all(|w| *w == 0) => *word,
        _ => return None,
    };
    if value.sign_bit {
        // i64::MIN has no positive counterpart.
        (magnitude <= i64::MIN.unsigned_abs()).then(|| (magnitude as i64).wrapping_neg())
    } else {
        i64::try_from(magnitude).ok()
    }
}

fn parameter(value: JsParam) -> Result<Value, Failure> {
    Ok(match value {
        Either5::A(Null) => Value::Null,
        Either5::B(number) if !number.is_finite() => {
            return Err(invalid("expected a finite number"));
        }
        // An integral number in the exact range binds as INTEGER, as an id
        // or a count would. Everything else binds as REAL.
        Either5::B(number) if number.fract() == 0.0 && number.abs() <= MAX_SAFE as f64 => {
            Value::Integer(number as i64)
        }
        Either5::B(number) => Value::Real(number),
        Either5::C(big) => Value::Integer(
            integer(&big).ok_or_else(|| invalid("expected a bigint within 64 signed bits"))?,
        ),
        Either5::D(text) => Value::Text(text),
        Either5::E(bytes) => Value::Blob(bytes.to_vec()),
    })
}

/// `names` is `None` for positional values. Otherwise it pairs with `values`.
pub(crate) fn params(names: Option<Vec<String>>, values: Vec<JsParam>) -> Result<Params, Failure> {
    let values = values
        .into_iter()
        .map(parameter)
        .collect::<Result<Vec<_>, _>>()?;
    match names {
        None if values.is_empty() => Ok(Params::None),
        None => Ok(Params::Positional(values)),
        Some(names) if names.len() == values.len() => {
            let named = names.into_iter().zip(values);
            Ok(Params::Named(
                named.map(|(name, value)| (name.into(), value)).collect(),
            ))
        }
        Some(_) => Err(invalid("expected one name per value")),
    }
}

/// A fully read result. It is plain data, so it can cross threads.
pub(crate) struct Table {
    pub(crate) columns: Vec<String>,
    pub(crate) rows: Vec<Vec<Value>>,
}

pub(crate) fn cells(row: &Row) -> akidb_s::turso::Result<Vec<Value>> {
    (0..row.column_count()).map(|i| row.get_value(i)).collect()
}

fn exact(value: i64) -> bool {
    (-MAX_SAFE..=MAX_SAFE).contains(&value)
}

/// Refuse a result that a JavaScript number cannot hold exactly.
pub(crate) fn check_range(rows: &[Vec<Value>], bigint: bool) -> Result<(), Failure> {
    let unsafe_integer = |v: &Value| matches!(v, Value::Integer(i) if !exact(*i));
    if !bigint && rows.iter().flatten().any(unsafe_integer) {
        return Err(Failure::new(
            INTEGER_RANGE,
            "an integer in the result is outside the safe range of a number, read it with \
             bigint: true. The statement has already run",
        ));
    }
    Ok(())
}

/// Call on the JavaScript thread, after `check_range`.
pub(crate) fn cell(value: Value, bigint: bool) -> JsCell {
    match value {
        Value::Null => Either5::A(Null),
        Value::Integer(i) if bigint => Either5::C(BigInt::from(i)),
        Value::Integer(i) => Either5::B(i as f64),
        Value::Real(x) => Either5::B(x),
        Value::Text(text) => Either5::D(text),
        Value::Blob(bytes) => Either5::E(Buffer::from(bytes)),
    }
}

pub(crate) fn rows(rows: Vec<Vec<Value>>, bigint: bool) -> Vec<Vec<JsCell>> {
    rows.into_iter()
        .map(|row| row.into_iter().map(|v| cell(v, bigint)).collect())
        .collect()
}

/// A row id arrives after its batch has committed, so it must never fail
/// the call. One that a number cannot hold exactly is always a bigint.
pub(crate) fn rowid(value: Option<i64>, bigint: bool) -> JsRowid {
    match value {
        None => Either3::A(Null),
        Some(i) if bigint || !exact(i) => Either3::C(BigInt::from(i)),
        Some(i) => Either3::B(i as f64),
    }
}

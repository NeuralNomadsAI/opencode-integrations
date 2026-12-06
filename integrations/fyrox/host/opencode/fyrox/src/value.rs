//! Reflected values to JSON and back, for any type the engine or the game reflects.
//!
//! Reading walks the reflection tree: known leaves become JSON values, collections become arrays
//! or objects, anything else its fields, and past `depth` its `Debug` text. Writing assigns JSON
//! into a clone of the current value, so the result always has the field's exact type and can go
//! through the editor's `SetPropertyCommand` (undo included).

use fyroxed_base::fyrox::core::{
    ImmutableString,
    algebra::{UnitQuaternion, Vector2, Vector3, Vector4},
    color::Color,
    reflect::Reflect,
};
use serde_json::{Map, Value, json};

const MAX_ITEMS: usize = 64;
const MAX_TEXT: usize = 400;

pub fn to_json(value: &dyn Reflect, depth: usize) -> Value {
    if let Some(variable) = value.as_inheritable_variable() {
        return to_json(variable.inner_value_ref(), depth);
    }
    if let Some(leaf) = leaf_to_json(value) {
        return leaf;
    }
    if let Some(handle) = value.as_handle() {
        return if handle.reflect_is_some() {
            Value::String(format!("{}:{}", handle.reflect_index(), handle.reflect_generation()))
        } else {
            Value::Null
        };
    }
    if depth == 0 {
        return debug_text(value);
    }
    if let Some(array) = value.as_array() {
        let items = (0..array.reflect_len().min(MAX_ITEMS))
            .filter_map(|index| array.reflect_index(index))
            .map(|item| to_json(item, depth - 1))
            .collect();
        return Value::Array(items);
    }
    if let Some(map) = value.as_hash_map() {
        let mut out = Map::new();
        for index in 0..map.reflect_len().min(MAX_ITEMS) {
            if let Some((key, item)) = map.reflect_get_at(index) {
                out.insert(fyroxed_base::fyrox::core::reflect::make_hash_map_key(key), to_json(item, depth - 1));
            }
        }
        return Value::Object(out);
    }
    let mut fields = Map::new();
    value.fields_ref(&mut |list| {
        for field in list {
            fields.insert(field.name.to_string(), to_json(field.value, depth - 1));
        }
    });
    if fields.is_empty() { debug_text(value) } else { Value::Object(fields) }
}

/// The field's type, for the agent to know what to write.
pub fn type_name(value: &dyn Reflect) -> String {
    let value = value.as_inheritable_variable().map(|v| v.inner_value_ref()).unwrap_or(value);
    value.type_info_ref().type_name.to_string()
}

fn debug_text(value: &dyn Reflect) -> Value {
    let mut text = format!("{value:?}");
    if text.len() > MAX_TEXT {
        let cut = (0..=MAX_TEXT).rev().find(|i| text.is_char_boundary(*i)).unwrap_or(0);
        text.truncate(cut);
        text.push('…');
    }
    Value::String(text)
}

fn leaf_to_json(value: &dyn Reflect) -> Option<Value> {
    macro_rules! numbers {
        ($($t:ty),*) => {$(
            if let Some(v) = value.downcast_ref::<$t>() { return Some(json!(v)); }
        )*};
    }
    numbers!(bool, f32, f64, i8, i16, i32, i64, u8, u16, u32, u64, usize, isize, String);
    if let Some(v) = value.downcast_ref::<ImmutableString>() {
        return Some(Value::String(v.to_string()));
    }
    if let Some(v) = value.downcast_ref::<Vector2<f32>>() {
        return Some(json!([v.x, v.y]));
    }
    if let Some(v) = value.downcast_ref::<Vector3<f32>>() {
        return Some(json!([v.x, v.y, v.z]));
    }
    if let Some(v) = value.downcast_ref::<Vector4<f32>>() {
        return Some(json!([v.x, v.y, v.z, v.w]));
    }
    if let Some(v) = value.downcast_ref::<UnitQuaternion<f32>>() {
        let (x, y, z) = v.euler_angles();
        return Some(json!({ "euler_deg": [x.to_degrees(), y.to_degrees(), z.to_degrees()] }));
    }
    if let Some(v) = value.downcast_ref::<Color>() {
        return Some(json!([v.r, v.g, v.b, v.a]));
    }
    None
}

/// Assigns `json` into `target` in place: leaves by type, structs field by field (only the keys
/// given), arrays item by item. Collections keep their length.
pub fn assign(target: &mut dyn Reflect, json: &Value) -> Result<(), String> {
    if target.as_inheritable_variable().is_some() {
        let variable = target.as_inheritable_variable_mut().expect("checked above");
        variable.mark_modified();
        return assign(variable.inner_value_mut(), json);
    }
    if assign_leaf(target, json)? {
        return Ok(());
    }
    if let Some(handle) = target.as_handle_mut() {
        let (index, generation) = match json {
            Value::Null => (0, 0),
            Value::String(text) => parse_handle(text).ok_or("a handle is \"index:generation\" or null")?,
            _ => return Err("a handle is \"index:generation\" or null".into()),
        };
        handle.reflect_set_index(index);
        handle.reflect_set_generation(generation);
        return Ok(());
    }
    match json {
        Value::Array(items) => {
            let array = target.as_array_mut().ok_or("this field is not a list")?;
            if items.len() > array.reflect_len() {
                return Err(format!(
                    "the list has {} items: add items with add_item before setting them",
                    array.reflect_len()
                ));
            }
            for (index, item) in items.iter().enumerate() {
                let slot = array.reflect_index_mut(index).ok_or("list item out of range")?;
                assign(slot, item).map_err(|error| format!("[{index}]: {error}"))?;
            }
            Ok(())
        }
        Value::Object(fields) => {
            for (name, item) in fields {
                let mut result = Err(format!("no field named {name}"));
                target.find_field_mut(name, &mut |field| {
                    if let Some(field) = field {
                        result = assign(field, item).map_err(|error| format!("{name}: {error}"));
                    }
                });
                result?;
            }
            Ok(())
        }
        _ => Err(format!(
            "cannot write {json} into a {}: give its fields as an object",
            target.type_info_ref().type_name
        )),
    }
}

/// New values for the field `current` holds: a copy of the whole field with `json` assigned, then,
/// for an inheritable field, its bare inner value too (what a property behind a setter takes).
pub fn candidates(current: &dyn Reflect, json: &Value) -> Result<Vec<Box<dyn Reflect>>, String> {
    let mut whole = current.try_clone_box().ok_or("this property cannot be copied, so it cannot be set")?;
    assign(whole.as_mut(), json)?;
    let mut out = vec![whole];
    if let Some(mut inner) = current.as_inheritable_variable().and_then(|v| v.inner_value_ref().try_clone_box()) {
        assign(inner.as_mut(), json)?;
        out.push(inner);
    }
    Ok(out)
}

pub fn parse_handle(text: &str) -> Option<(u32, u32)> {
    let (index, generation) = text.split_once(':')?;
    Some((index.parse().ok()?, generation.parse().ok()?))
}

fn floats<const N: usize>(json: &Value) -> Result<[f32; N], String> {
    let items = json.as_array().filter(|items| items.len() == N).ok_or(format!("expected {N} numbers"))?;
    let mut out = [0.0; N];
    for (slot, item) in out.iter_mut().zip(items) {
        *slot = item.as_f64().ok_or(format!("expected {N} numbers"))? as f32;
    }
    Ok(out)
}

fn assign_leaf(target: &mut dyn Reflect, json: &Value) -> Result<bool, String> {
    macro_rules! integers {
        ($($t:ty),*) => {$(
            if let Some(v) = target.downcast_mut::<$t>() {
                let n = json.as_i64().ok_or("expected an integer")?;
                *v = <$t>::try_from(n).map_err(|_| format!("{n} is out of range"))?;
                return Ok(true);
            }
        )*};
    }
    if let Some(v) = target.downcast_mut::<bool>() {
        *v = json.as_bool().ok_or("expected true or false")?;
        return Ok(true);
    }
    if let Some(v) = target.downcast_mut::<f32>() {
        *v = json.as_f64().ok_or("expected a number")? as f32;
        return Ok(true);
    }
    if let Some(v) = target.downcast_mut::<f64>() {
        *v = json.as_f64().ok_or("expected a number")?;
        return Ok(true);
    }
    integers!(i8, i16, i32, i64, u8, u16, u32, u64, usize, isize);
    if let Some(v) = target.downcast_mut::<String>() {
        *v = json.as_str().ok_or("expected a string")?.to_string();
        return Ok(true);
    }
    if let Some(v) = target.downcast_mut::<ImmutableString>() {
        *v = ImmutableString::new(json.as_str().ok_or("expected a string")?);
        return Ok(true);
    }
    if let Some(v) = target.downcast_mut::<Vector2<f32>>() {
        let [x, y] = floats(json)?;
        *v = Vector2::new(x, y);
        return Ok(true);
    }
    if let Some(v) = target.downcast_mut::<Vector3<f32>>() {
        let [x, y, z] = floats(json)?;
        *v = Vector3::new(x, y, z);
        return Ok(true);
    }
    if let Some(v) = target.downcast_mut::<Vector4<f32>>() {
        let [x, y, z, w] = floats(json)?;
        *v = Vector4::new(x, y, z, w);
        return Ok(true);
    }
    if let Some(v) = target.downcast_mut::<UnitQuaternion<f32>>() {
        let angles = json.get("euler_deg").unwrap_or(json);
        let [x, y, z] = floats(angles).map_err(|_| "a rotation is {\"euler_deg\": [x, y, z]}")?;
        *v = UnitQuaternion::from_euler_angles(x.to_radians(), y.to_radians(), z.to_radians());
        return Ok(true);
    }
    if let Some(v) = target.downcast_mut::<Color>() {
        let items = json.as_array().filter(|items| items.len() == 3 || items.len() == 4);
        let items = items.ok_or("a color is [r, g, b] or [r, g, b, a], 0 to 255")?;
        let channel = |index: usize| {
            items.get(index).map_or(Ok(255), |item| {
                item.as_u64().and_then(|n| u8::try_from(n).ok()).ok_or("channels are 0 to 255")
            })
        };
        *v = Color::from_rgba(channel(0)?, channel(1)?, channel(2)?, channel(3)?);
        return Ok(true);
    }
    Ok(false)
}

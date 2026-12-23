//! Native Android TextToSpeech (TTS) bridge.
//!
//! Calls `@JvmStatic` methods on `app.solomd.MainActivity` via JNI (same pattern
//! as `saf_android.rs`). Off-Android these commands compile to harmless stubs so
//! desktop builds stay untouched; the frontend falls back to `speechSynthesis`
//! when running outside Android.

use serde::{Deserialize, Serialize};

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub struct TtsStatus {
    #[serde(default)]
    pub seq: u64,
    pub status: String,
    pub index: usize,
    pub total: usize,
    pub rate: f32,
    #[serde(default)]
    pub error: String,
}

fn sanitize_rate(rate: f32) -> f32 {
    if rate.is_finite() {
        rate.clamp(0.5, 2.5)
    } else {
        1.0
    }
}

impl TtsStatus {
    #[cfg(not(target_os = "android"))]
    fn idle() -> Self {
        Self {
            seq: 0,
            status: "idle".into(),
            index: 0,
            total: 0,
            rate: 1.0,
            error: String::new(),
        }
    }
}

#[tauri::command]
pub fn tts_speak(chunks: Vec<String>, rate: f32, lang: Option<String>) -> Result<TtsStatus, String> {
    #[cfg(target_os = "android")]
    {
        imp::speak(&chunks, rate, lang.as_deref().unwrap_or(""))
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = (chunks, rate, lang);
        Err("Native Android TTS is Android-only".into())
    }
}

#[tauri::command]
pub fn tts_pause() -> Result<TtsStatus, String> {
    #[cfg(target_os = "android")]
    {
        imp::call_status("ttsPause")
    }
    #[cfg(not(target_os = "android"))]
    {
        Ok(TtsStatus::idle())
    }
}

#[tauri::command]
pub fn tts_resume() -> Result<TtsStatus, String> {
    #[cfg(target_os = "android")]
    {
        imp::call_status("ttsResume")
    }
    #[cfg(not(target_os = "android"))]
    {
        Ok(TtsStatus::idle())
    }
}

#[tauri::command]
pub fn tts_stop() -> Result<TtsStatus, String> {
    #[cfg(target_os = "android")]
    {
        imp::call_status("ttsStop")
    }
    #[cfg(not(target_os = "android"))]
    {
        Ok(TtsStatus::idle())
    }
}

#[tauri::command]
pub fn tts_set_rate(rate: f32) -> Result<TtsStatus, String> {
    #[cfg(target_os = "android")]
    {
        imp::set_rate(rate)
    }
    #[cfg(not(target_os = "android"))]
    {
        let mut s = TtsStatus::idle();
        s.rate = sanitize_rate(rate);
        Ok(s)
    }
}

#[tauri::command]
pub fn tts_status() -> Result<TtsStatus, String> {
    #[cfg(target_os = "android")]
    {
        imp::call_status("ttsStatus")
    }
    #[cfg(not(target_os = "android"))]
    {
        Ok(TtsStatus::idle())
    }
}

#[cfg(target_os = "android")]
mod imp {
    use super::TtsStatus;
    use jni::objects::{JClass, JObject, JString, JValue};
    use jni::JavaVM;

    const CLS: &str = "app/solomd/MainActivity";
    const CLS_DOT: &str = "app.solomd.MainActivity";

    fn with_env<T>(f: impl FnOnce(&mut jni::JNIEnv) -> Result<T, String>) -> Result<T, String> {
        let ctx = ndk_context::android_context();
        let vm = unsafe { JavaVM::from_raw(ctx.vm().cast()) }.map_err(|e| e.to_string())?;
        let mut env = vm.attach_current_thread().map_err(|e| e.to_string())?;
        let out = f(&mut env);
        // Never return to Chromium's JavaBridge with a pending Java exception.
        if env.exception_check().unwrap_or(false) {
            let _ = env.exception_clear();
        }
        out
    }

    fn check_exc(env: &mut jni::JNIEnv, what: &str) -> Result<(), String> {
        if env.exception_check().unwrap_or(false) {
            let _ = env.exception_clear();
            return Err(format!("java exception in {what}"));
        }
        Ok(())
    }

    fn main_activity_class<'a>(env: &mut jni::JNIEnv<'a>) -> Result<JClass<'a>, String> {
        if let Ok(cls) = env.find_class(CLS) {
            return Ok(cls);
        }
        let _ = env.exception_clear();

        let ctx = ndk_context::android_context();
        let app_ctx = unsafe { JObject::from_raw(ctx.context().cast()) };
        if app_ctx.is_null() {
            return Err("Android context is null".into());
        }
        let loader_res =
            env.call_method(&app_ctx, "getClassLoader", "()Ljava/lang/ClassLoader;", &[]);
        check_exc(env, "getClassLoader")?;
        let loader = loader_res
            .map_err(|e| e.to_string())?
            .l()
            .map_err(|e| e.to_string())?;
        let cname = env.new_string(CLS_DOT).map_err(|e| e.to_string())?;
        let cls_res = env.call_method(
            &loader,
            "loadClass",
            "(Ljava/lang/String;)Ljava/lang/Class;",
            &[JValue::Object(&cname)],
        );
        check_exc(env, "loadClass(MainActivity)")?;
        let cls_obj = cls_res
            .map_err(|e| e.to_string())?
            .l()
            .map_err(|e| e.to_string())?;
        Ok(JClass::from(cls_obj))
    }

    fn call_str_in_env(
        env: &mut jni::JNIEnv,
        method: &str,
        sig: &str,
        args: &[JValue],
    ) -> Result<String, String> {
        let cls = main_activity_class(env)?;
        let res = env.call_static_method(cls, method, sig, args);
        check_exc(env, method)?;
        let obj = res
            .map_err(|e| e.to_string())?
            .l()
            .map_err(|e| e.to_string())?;
        if obj.is_null() {
            return Err(format!("{method} returned null"));
        }
        let s: String = env
            .get_string(&JString::from(obj))
            .map_err(|e| e.to_string())?
            .into();
        Ok(s)
    }

    fn call_str(method: &str, sig: &str, args: &[JValue]) -> Result<String, String> {
        with_env(|env| call_str_in_env(env, method, sig, args))
    }

    fn unwrap_status(json: &str) -> Result<TtsStatus, String> {
        let v: serde_json::Value = serde_json::from_str(json).map_err(|e| e.to_string())?;
        if v.get("ok").and_then(|b| b.as_bool()).unwrap_or(false) {
            let val = v.get("v").cloned().unwrap_or(serde_json::Value::Null);
            serde_json::from_value(val).map_err(|e| e.to_string())
        } else {
            Err(v
                .get("e")
                .and_then(|e| e.as_str())
                .unwrap_or("TTS error")
                .to_string())
        }
    }

    fn jstr<'a>(env: &mut jni::JNIEnv<'a>, s: &str) -> Result<JObject<'a>, String> {
        env.new_string(s).map(Into::into).map_err(|e| e.to_string())
    }

    pub fn speak(chunks: &[String], rate: f32, lang: &str) -> Result<TtsStatus, String> {
        let chunks_json = serde_json::to_string(chunks).map_err(|e| e.to_string())?;
        let rate_str = format!("{:.2}", super::sanitize_rate(rate));
        let json = with_env(|env| {
            let a = jstr(env, &chunks_json)?;
            let b = jstr(env, &rate_str)?;
            let c = jstr(env, lang)?;
            call_str_in_env(
                env,
                "ttsSpeak",
                "(Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;)Ljava/lang/String;",
                &[JValue::Object(&a), JValue::Object(&b), JValue::Object(&c)],
            )
        })?;
        unwrap_status(&json)
    }

    pub fn set_rate(rate: f32) -> Result<TtsStatus, String> {
        let rate_str = format!("{:.2}", super::sanitize_rate(rate));
        let json = with_env(|env| {
            let a = jstr(env, &rate_str)?;
            call_str_in_env(
                env,
                "ttsSetRate",
                "(Ljava/lang/String;)Ljava/lang/String;",
                &[JValue::Object(&a)],
            )
        })?;
        unwrap_status(&json)
    }

    pub fn call_status(method: &str) -> Result<TtsStatus, String> {
        let json = call_str(method, "()Ljava/lang/String;", &[])?;
        unwrap_status(&json)
    }
}

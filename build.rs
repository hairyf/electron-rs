use std::{env, fmt::Write as _, fs, io, path::{Path, PathBuf}};

fn main() -> io::Result<()> {
  println!("cargo:rerun-if-changed=assets");
  println!("cargo:rerun-if-changed=native/appkit.mm");
  let root = PathBuf::from(env::var_os("CARGO_MANIFEST_DIR").ok_or_else(|| io::Error::other("missing CARGO_MANIFEST_DIR"))?);
  let assets_dir = root.join("assets");
  let mut files = Vec::new();
  collect(&assets_dir, &mut files)?;
  files.sort();
  let main_cjs = assets_dir.join("main.cjs");
  if !files.iter().any(|file| file == &main_cjs) {
    return Err(io::Error::other("missing Electron assets; run `pnpm run build` before Cargo"));
  }
  let mut source = String::from("const ASSETS: &[(&str, &[u8])] = &[\n");
  for file in &files {
    let name = file.strip_prefix(&assets_dir).map_err(io::Error::other)?.to_string_lossy().replace('\\', "/");
    let _ = writeln!(source, "  ({name:?}, include_bytes!({:?})),", file.to_string_lossy());
  }
  let _ = writeln!(source, "  (\"appkit.mm\", include_bytes!({:?})),\n];", root.join("native/appkit.mm").to_string_lossy());
  let output = PathBuf::from(env::var_os("OUT_DIR").ok_or_else(|| io::Error::other("missing OUT_DIR"))?).join("assets.rs");
  fs::write(output, source)
}

fn collect(directory: &Path, files: &mut Vec<PathBuf>) -> io::Result<()> {
  for entry in fs::read_dir(directory)? {
    let entry = entry?;
    let kind = entry.file_type()?;
    let path = entry.path();
    if kind.is_dir() {
      collect(&path, files)?;
    } else if kind.is_file() && path.extension().is_some_and(|extension| extension == "cjs") {
      files.push(path);
    }
  }
  Ok(())
}

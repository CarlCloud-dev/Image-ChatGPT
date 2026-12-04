#!/usr/bin/env python3
"""Cold backup/restore for the Linux service. No third-party Python modules."""
import argparse
import hashlib
import io
import json
import os
from pathlib import Path, PurePosixPath
import shutil
import subprocess
import tarfile
import tempfile
import time


def docker(*args, input=None):
    return subprocess.run(["docker", *args], input=input, text=True, capture_output=True,
                          check=True, timeout=180).stdout.strip()


def admin(container, operation, state=None):
    # Authentication remains inside the container. Never print the key.
    script = r"""
const key=require('/data/config/local_api.json').api_key;
async function call(p,b){const r=await fetch('http://127.0.0.1:8765'+p,{headers:{authorization:'Bearer '+key,'content-type':'application/json'},...(b?{method:'POST',body:JSON.stringify(b)}:{})});if(!r.ok)throw Error(p+' HTTP '+r.status);return r.json()}
const idle=s=>!s.browser_reset.running&&Object.values(s.providers).every(p=>!p.queue.active&&!p.queue.queued&&p.accounts.every(a=>!a.busy));
(async()=>{
 if(OP==='gate'){
  const s=await call('/admin/status');if(!idle(s))throw Error('Tasks or browser operations are active; try later');
  try{await call('/admin/api',{enabled:false});await new Promise(r=>setTimeout(r,1500));if(!idle(await call('/admin/status')))throw Error('A task arrived; backup cancelled');}
  catch(e){await call('/admin/api',{enabled:s.api_enabled});throw e;}
  console.log(JSON.stringify({api_enabled:s.api_enabled,accounts:Object.entries(s.providers).flatMap(([m,p])=>p.accounts.filter(a=>a.enabled&&a.browser).map(a=>({model:m,account_id:a.id})))}));
 }else{
  try{for(const a of STATE.accounts)await call('/admin/browser',a);}
  finally{await call('/admin/api',{enabled:STATE.api_enabled});}
  console.log('{}');
 }
})().catch(e=>{console.error(e.message);process.exitCode=1});
"""
    script = "const OP=" + json.dumps(operation) + ";const STATE=" + json.dumps(state) + ";\n" + script
    return json.loads(docker("exec", "-i", container, "node", "-", input=script))


def digest(file):
    h = hashlib.sha256()
    with file.open("rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


SKIP = {"node_modules", ".git", "test-results", "__pycache__", "Cache", "Code Cache", "GPUCache", "DawnCache", "Crashpad", "logs"}
LOCKS = {"SingletonLock", "SingletonSocket", "SingletonCookie", "DevToolsActivePort"}


def files(root):
    for directory, dirs, names in os.walk(root, followlinks=False):
        dirs[:] = [d for d in dirs if d not in SKIP and not (Path(directory) / d).is_symlink()]
        for name in names:
            p = Path(directory) / name
            if name not in LOCKS and not p.is_symlink() and p.is_file():
                yield p


def write_bundle(project, data, output):
    candidates = []
    for name in ("package.json", "package-lock.json", ".dockerignore", "config/selectors.json"):
        candidates.append((project / name, name))
    for name in ("electron", "server"):
        for p in files(project / name):
            rel = p.relative_to(project)
            if (name == "server" and (rel.parts[1] in {"data", "排查记录"} or p.name == ".env")) or "bin" in rel.parts:
                continue
            candidates.append((p, rel.as_posix()))
    candidates.extend((p, "server/data/" + p.relative_to(data).as_posix()) for p in files(data))
    manifest = {"version": 1, "created_at": time.time(), "files": {}}
    output.parent.mkdir(parents=True, exist_ok=True)
    fd = os.open(output, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        with os.fdopen(fd, "wb") as dest, tarfile.open(fileobj=dest, mode="w:gz") as tar:
            for p, name in candidates:
                manifest["files"][name] = {"sha256": digest(p), "size": p.stat().st_size}
                tar.add(p, arcname=name, recursive=False)
            raw = json.dumps(manifest).encode()
            info = tarfile.TarInfo("manifest.json"); info.size = len(raw); info.mode = 0o600
            tar.addfile(info, io.BytesIO(raw))
    except BaseException:
        output.unlink(missing_ok=True)
        raise
    return len(candidates)


def backup(args):
    project = args.project.resolve(); data = (args.data or project / "server/data").resolve()
    output = args.output.resolve()
    if output == project or project in output.parents or data in output.parents:
        raise ValueError("Backup destination must be outside the project and data directories")
    if output.exists(): raise ValueError("Backup already exists")
    if not (data / "config/local_api.json").is_file(): raise ValueError("No service data found")
    info = json.loads(docker("inspect", args.container))[0]
    mount = next((m for m in info["Mounts"] if m["Destination"] == "/data"), None)
    if not mount or Path(mount["Source"]).resolve() != data:
        raise ValueError("Container /data mount does not match the requested data directory")
    state = None
    try:
        if info["State"]["Running"]:
            if not args.stop_idle: raise ValueError("Container is running; use --stop-idle for a checked cold backup")
            state = admin(args.container, "gate")
            docker("stop", "-t", "30", args.container)
        count = write_bundle(project, data, output)
        print(json.dumps({"backup": str(output), "files": count, "sha256": digest(output)}))
    finally:
        if state is not None:
            docker("start", args.container)
            # Wait for the Node listener before restoring browsers and API.
            for attempt in range(60):
                try:
                    docker("exec", args.container, "node", "-e", "fetch('http://127.0.0.1:8765/').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))")
                    break
                except subprocess.CalledProcessError:
                    if attempt == 59: raise
                    time.sleep(1)
            admin(args.container, "restore", state)


def restore(archive, target):
    target = target.resolve()
    if target.exists(): raise ValueError("Restore target must not exist; existing service data is never overwritten")
    target.parent.mkdir(parents=True, exist_ok=True)
    stage = Path(tempfile.mkdtemp(prefix=".image-restore-", dir=target.parent))
    try:
        with tarfile.open(archive, "r:gz") as tar:
            members = tar.getmembers(); names = set()
            for member in members:
                name = PurePosixPath(member.name)
                if not member.isfile() or name.is_absolute() or ".." in name.parts or "\\" in member.name or ":" in member.name or member.name in names:
                    raise ValueError("Unsafe or duplicate archive entry")
                if member.name != name.as_posix() or name.parts[0] not in {"server", "electron", "config", "package.json", "package-lock.json", ".dockerignore", "manifest.json"}:
                    raise ValueError("Unexpected archive path")
                names.add(member.name)
            metadata = tar.getmember("manifest.json")
            if metadata.size > 32 * 1024 * 1024: raise ValueError("Manifest too large")
            manifest = json.load(tar.extractfile(metadata))
            if manifest.get("version") != 1 or set(manifest["files"]) != names - {"manifest.json"}:
                raise ValueError("Invalid manifest")
            if shutil.disk_usage(stage).free < sum(m.size for m in members) + 256 * 1024 * 1024:
                raise ValueError("Not enough free disk space")
            for member in members:
                if member.name == "manifest.json": continue
                expected = manifest["files"][member.name]
                if expected["size"] != member.size: raise ValueError("Size mismatch")
                dest = stage / member.name; dest.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
                with dest.open("xb") as f, tar.extractfile(member) as source:
                    shutil.copyfileobj(source, f)
                dest.chmod(0o600)
                os.utime(dest, (member.mtime, member.mtime))
                if digest(dest) != expected["sha256"]: raise ValueError("Checksum mismatch: " + member.name)
        os.rename(stage, target)
        print(json.dumps({"restored": str(target), "files": len(names) - 1}))
    finally:
        if stage.exists(): shutil.rmtree(stage)


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    b = sub.add_parser("backup")
    b.add_argument("--project", type=Path, default=Path(__file__).resolve().parent.parent)
    b.add_argument("--data", type=Path)
    b.add_argument("--container", required=True)
    b.add_argument("--output", type=Path, required=True)
    b.add_argument("--stop-idle", action="store_true")
    r = sub.add_parser("restore"); r.add_argument("archive", type=Path); r.add_argument("target", type=Path)
    args = parser.parse_args()
    try:
        if args.command == "backup": backup(args)
        else: restore(args.archive, args.target)
    except subprocess.CalledProcessError as e:
        parser.exit(1, (e.stderr or "Docker command failed")[-1000:] + "\n")
    except Exception as e:
        parser.exit(1, str(e) + "\n")


if __name__ == "__main__": main()

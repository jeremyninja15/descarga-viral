const express = require("express");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");

const app = express();
const PORT = process.env.PORT || 3000;
const YTDLP = process.env.YTDLP_PATH || "/opt/yt-dlp/bin/yt-dlp";
const PUBLIC_DIR = path.join(__dirname, "public");
const ALLOWED_HOSTS = [
  "youtube.com","youtu.be","youtube-nocookie.com","instagram.com","instagr.am",
  "tiktok.com","vm.tiktok.com","facebook.com","fb.watch","fb.com","x.com","twitter.com",
  "reddit.com","redd.it","v.redd.it","vimeo.com","dailymotion.com","twitch.tv",
  "clips.twitch.tv","pinterest.com","pin.it","snapchat.com","soundcloud.com",
  "streamable.com","bilibili.com","tumblr.com","linkedin.com"
];
let activeDownloads = 0;
const activeJobs = new Map();
const recentRequests = new Map();

app.disable("x-powered-by");
app.use(express.json({limit:"20kb"}));
app.use(express.static(PUBLIC_DIR, {
  extensions:["html"],
  setHeaders(res,filePath) {
    if(path.basename(filePath)==="index.html") {
      res.setHeader("Cache-Control","no-store, no-cache, must-revalidate, proxy-revalidate");
      res.setHeader("Pragma","no-cache");
      res.setHeader("Expires","0");
    }
  }
}));

function validUrl(value) {
  let u;
  try { u = new URL(value); } catch { return null; }
  if (!["http:","https:"].includes(u.protocol) || u.username || u.password) return null;
  const host = u.hostname.toLowerCase().replace(/^www\./,"");
  const allowed = ALLOWED_HOSTS.some(d => host === d || host.endsWith("." + d));
  if (!allowed) return null;
  return u;
}
function rateLimit(req,res,next) {
  const ip = req.headers["x-forwarded-for"]?.split(",")[0]?.trim() || req.socket.remoteAddress || "unknown";
  const now = Date.now();
  const old = recentRequests.get(ip) || [];
  const fresh = old.filter(t => now-t < 60_000);
  if (fresh.length >= 8) return res.status(429).json({error:"Demasiadas solicitudes. Espera un minuto."});
  fresh.push(now); recentRequests.set(ip,fresh); next();
}
app.use("/api", rateLimit);

function runYtDlp(args, timeout=180000, jobId=null) {
  return new Promise((resolve,reject) => {
    const child = spawn(YTDLP,args,{stdio:["ignore","pipe","pipe"]});
    let stdout="", stderr="", done=false;
    if(jobId) activeJobs.set(jobId,child);
    const timer=setTimeout(()=>{child.kill("SIGKILL"); if(!done){done=true;reject(new Error("La operación tardó demasiado."));}},timeout);
    child.stdout.on("data",d=>{stdout+=d.toString(); if(stdout.length>2_000_000) child.kill("SIGKILL");});
    child.stderr.on("data",d=>{stderr+=d.toString(); if(stderr.length>500_000) stderr=stderr.slice(-500_000);});
    child.on("error",e=>{clearTimeout(timer); if(jobId) activeJobs.delete(jobId); if(!done){done=true;reject(e);}});
    child.on("close",code=>{clearTimeout(timer); if(jobId && activeJobs.get(jobId)===child) activeJobs.delete(jobId); if(done)return; done=true; if(code===0)resolve(stdout.trim()); else reject(new Error(stderr.trim().split("\n").slice(-3).join(" ") || "No se pudo procesar el enlace."));});
  });
}

app.post("/api/info", async (req,res) => {
  const u=validUrl(req.body?.url);
  if(!u) return res.status(400).json({error:"Enlace no válido o plataforma no admitida."});
  try {
    const raw=await runYtDlp(["--dump-single-json","--skip-download","--no-warnings","--no-playlist",u.href],120000);
    const data=JSON.parse(raw);
    res.json({
      title:data.title || "Contenido multimedia",
      creator:data.uploader || data.channel || "",
      duration:Number(data.duration)||null,
      thumbnail:data.thumbnail || null,
      extractor:data.extractor_key || "",
      formats:(data.formats||[]).filter(f=>f.vcodec!=="none").slice(-12).map(f=>({format_id:f.format_id,ext:f.ext,height:f.height||null,filesize:f.filesize||f.filesize_approx||null,hasAudio:f.acodec!=="none"}))
    });
  } catch(e) {
    console.error("Error analizando enlace:",e.message);
    res.status(422).json({error:"No se pudo obtener información. El contenido puede ser privado, estar eliminado o requerir acceso que esta versión no tiene.",detail:e.message.slice(0,350)});
  }
});

app.post("/api/cancel", (req,res) => {
  const jobId=String(req.body?.jobId||"");
  const child=activeJobs.get(jobId);
  if(child){child.kill("SIGTERM"); return res.json({ok:true,cancelled:true});}
  return res.json({ok:true,cancelled:false});
});

app.post("/api/download", async (req,res) => {
  const u=validUrl(req.body?.url);
  if(!u) return res.status(400).json({error:"Enlace no válido o plataforma no admitida."});
  if(activeDownloads>=2) return res.status(429).json({error:"Hay dos descargas en curso. Inténtalo en unos minutos."});
  activeDownloads++;
  const jobId=String(req.get("X-Download-Job")||"").slice(0,120);
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"descarga-viral-"));
  try {
    const format=String(req.body?.format||"video");
    console.info("Solicitud de descarga recibida:",format==="audio"?"audio":"video");
    const args=["--no-warnings","--no-playlist","--no-progress","--restrict-filenames","-o",path.join(dir,"media.%(ext)s")];
    if(format==="audio") args.push("-x","--audio-format","mp3","--audio-quality","0");
    else args.push("-f","bestvideo*+bestaudio/best","--merge-output-format","mp4");
    args.push(u.href);
    await runYtDlp(args,300000,jobId||null);
    const names=fs.readdirSync(dir).filter(n=>!n.endsWith(".part") && !n.endsWith(".ytdl"));
    if(!names.length) throw new Error("El extractor no generó un archivo descargable.");
    const file=path.join(dir,names[0]);
    const ext=path.extname(names[0]) || ".mp4";
    const downloadName="descarga-viral"+ext;
    let cleaned=false;
    const cleanup=()=>{
      if(cleaned) return;
      cleaned=true;
      fs.rmSync(dir,{recursive:true,force:true});
    };
    res.download(file,downloadName,(err)=>{
      cleanup();
      if(err) {
        console.error("Error enviando descarga:",err.message);
        if(!res.headersSent) res.status(500).json({error:"El archivo se preparó, pero falló el envío. Inténtalo otra vez."});
      }
    });
    res.on("close",cleanup);
  } catch(e) {
    console.error("Error preparando descarga:",e.message);
    fs.rmSync(dir,{recursive:true,force:true});
    if(!res.headersSent) res.status(422).json({error:"No se pudo descargar este contenido.",detail:e.message.slice(0,350)});
  } finally {
    activeDownloads--;
  }
});

app.get("/health",(_req,res)=>res.json({ok:true,service:"Descarga Viral"}));
app.listen(PORT,"0.0.0.0",()=>console.log("Descarga Viral escuchando en "+PORT));

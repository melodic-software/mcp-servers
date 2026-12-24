import { execFile as nodeExecFile } from "node:child_process";
import path from "node:path";

const SYSTEM_SID = "S-1-5-18";
const SID = /^S-1-\d+(?:-\d+)+$/;
const SDDL = /^O:(S-1-\d+(?:-\d+)+|[A-Z]{2})D:((?:P|AI|AR)*)((?:\([^()]*\))*)$/;
const TARGET_VARIABLE = "SQL_SERVER_ACL_TARGET";

// GetAccessControl: https://learn.microsoft.com/en-us/dotnet/api/system.io.file.getaccesscontrol?view=netframework-4.8.1
// SDDL aliases: https://learn.microsoft.com/en-us/windows/win32/secauthz/sid-strings
export const NUMERIC_SIDS =
  "$sddl = [regex]::Replace($sddl, '(?<=^O:|;)[A-Z]{2}(?=D:|\\))', [System.Text.RegularExpressions.MatchEvaluator] { param($m) [System.Security.Principal.SecurityIdentifier]::new($m.Value).Value })";

const INSPECT_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  `$target = $env:${TARGET_VARIABLE}`,
  "if ([System.IO.Directory]::Exists($target)) { $security = [System.IO.Directory]::GetAccessControl($target) } else { $security = [System.IO.File]::GetAccessControl($target) }",
  "$user = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value",
  "$sddl = $security.GetSecurityDescriptorSddlForm('Access, Owner')",
  NUMERIC_SIDS,
  "[Console]::Out.Write('user=' + $user + [char]10 + 'sddl=' + $sddl + [char]10)",
].join("; ");

const normalize = (sid) => (sid === "SY" ? SYSTEM_SID : sid);

function parseSddl(sddl) {
  const match = typeof sddl === "string" ? SDDL.exec(sddl) : null;
  if (match === null) return undefined;
  const [, owner, flags, aces] = match;
  return {
    owner: normalize(owner),
    flags,
    aces: [...aces.matchAll(/\(([^()]*)\)/g)].map(([, ace]) => ace.split(";")),
  };
}

export function checkSddl(sddl, userSid) {
  if (typeof userSid !== "string" || !SID.test(userSid)) return false;
  const parsed = parseSddl(sddl);
  if (parsed === undefined || parsed.owner !== userSid) return false;
  if (!(parsed.flags.match(/AI|AR|P/g) ?? []).includes("P")) return false;
  return parsed.aces.every((fields) => {
    if (fields.length !== 6) return false;
    const [type, aceFlags, , , , trustee] = fields;
    if (type !== "A" || aceFlags.length % 2 !== 0) return false;
    if ((aceFlags.match(/../g) ?? []).includes("ID")) return false;
    const sid = normalize(trustee);
    return sid === userSid || sid === SYSTEM_SID;
  });
}

export function parseVerifyOutput(text) {
  if (typeof text !== "string") return undefined;
  const lines = text.replace(/\r?\n$/, "").split(/\r?\n/);
  if (lines.length !== 2 || !lines[0].startsWith("user=") || !lines[1].startsWith("sddl="))
    return undefined;
  const userSid = lines[0].slice("user=".length);
  const sddl = lines[1].slice("sddl=".length);
  if (!SID.test(userSid) || sddl === "") return undefined;
  return { userSid, sddl };
}

export function createWindowsAcl({ execFile = nodeExecFile, env = process.env, timeoutMs } = {}) {
  if (typeof timeoutMs !== "number" || timeoutMs <= 0)
    throw new TypeError("createWindowsAcl needs timeoutMs, a positive number");
  const rootName = Object.keys(env).find((name) => name.toUpperCase() === "SYSTEMROOT");
  const root = rootName === undefined ? undefined : env[rootName];
  if (typeof root !== "string" || !path.win32.isAbsolute(root) || /^[\\/](?![\\/])/.test(root)) {
    throw new TypeError("createWindowsAcl needs SystemRoot, an absolute path, in env");
  }
  const system32 = path.win32.join(root, "System32");
  const icacls = path.win32.join(system32, "icacls.exe");
  const whoami = path.win32.join(system32, "whoami.exe");
  const powershell = path.win32.join(system32, "WindowsPowerShell", "v1.0", "powershell.exe");
  const shellEnv = Object.fromEntries(
    Object.entries(env).filter(([name]) => name.toUpperCase() !== "PSMODULEPATH"),
  );

  const exec = (file, args, childEnv = env) =>
    new Promise((resolve, reject) => {
      execFile(
        file,
        args,
        { windowsHide: true, timeout: timeoutMs, env: childEnv, encoding: "utf8" },
        (error, stdout) => {
          if (error)
            reject(
              new Error(
                `${path.win32.basename(file)} failed with exit code ${error.code ?? "none"}`,
              ),
            );
          else resolve(String(stdout));
        },
      );
    });

  let userSid;
  function currentUserSid() {
    userSid ??= exec(whoami, ["/user", "/fo", "csv", "/nh"])
      .then((stdout) => {
        const sid = /"(S-1-\d+(?:-\d+)+)"\s*$/.exec(stdout.trim())?.[1];
        if (sid === undefined) throw new Error("whoami printed no user SID");
        return sid;
      })
      .catch((error) => {
        userSid = undefined;
        throw error;
      });
    return userSid;
  }

  async function inspect(target) {
    const stdout = await exec(
      powershell,
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", INSPECT_SCRIPT],
      { ...shellEnv, [TARGET_VARIABLE]: target },
    );
    const parsed = parseVerifyOutput(stdout);
    if (parsed === undefined)
      throw new Error("the access-control read printed an unexpected shape");
    return parsed;
  }

  async function ownAndCheck(target, sid, what) {
    let { sddl } = await inspect(target);
    if (parseSddl(sddl)?.owner !== sid) {
      await exec(icacls, [target, "/setowner", `*${sid}`]);
      ({ sddl } = await inspect(target));
    }
    if (!checkSddl(sddl, sid)) throw new Error(`the cache ${what} could not be made owner-only`);
  }

  return {
    currentUserSid,

    async protectDirectory(dir) {
      const sid = await currentUserSid();
      await exec(icacls, [dir, "/reset"]);
      await exec(icacls, [
        dir,
        "/inheritance:r",
        "/grant:r",
        `*${sid}:(OI)(CI)F`,
        `*${SYSTEM_SID}:(OI)(CI)F`,
      ]);
      await ownAndCheck(dir, sid, "directory");
    },

    async protectFile(file) {
      const sid = await currentUserSid();
      await exec(icacls, [file, "/reset"]);
      await exec(icacls, [file, "/inheritance:r", "/grant:r", `*${sid}:F`, `*${SYSTEM_SID}:F`]);
      await ownAndCheck(file, sid, "file");
    },

    async verify(target) {
      try {
        const { userSid: user, sddl } = await inspect(target);
        return checkSddl(sddl, user);
      } catch {
        return false;
      }
    },
  };
}

// `service systemd | launchd | windows`: prints what is needed to run the worker at startup, with absolute
// paths filled in (WVA worker.md "Running at startup"). Gas keys go in an environment file readable only by
// the worker's user, never in the unit itself.
import path from "node:path";

export function serviceText(kind, { node = process.execPath, script, home, name = "starknet-job-worker" }) {
  const envFile = path.join(home, "env");
  if (kind === "systemd") {
    return `# ~/.config/systemd/user/${name}.service
[Unit]
Description=Starknet job worker
After=network-online.target
Wants=network-online.target

[Service]
Environment=WORKER_HOME=${home}
# STARKNET_WORKER_PRIVATE_KEY_REFILL=0x...  (chmod 600 ${envFile})
EnvironmentFile=-${envFile}
ExecStart=${node} ${script} start
Restart=always
RestartSec=5
NoNewPrivileges=true
PrivateTmp=true

[Install]
WantedBy=default.target

# then:
#   systemctl --user daemon-reload
#   systemctl --user enable --now ${name}
#   loginctl enable-linger "$USER"        # keep running when logged out, start at boot
#   journalctl --user -u ${name} -f       # logs
`;
  }
  if (kind === "launchd") {
    const label = `org.k1.${name}`;
    return `<!-- ~/Library/LaunchAgents/${label}.plist  (not run as part of this release; test on the target Mac) -->
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${label}</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/sh</string><string>-c</string>
    <string>set -a; [ -f "${envFile}" ] &amp;&amp; . "${envFile}"; exec "${node}" "${script}" start</string>
  </array>
  <key>EnvironmentVariables</key><dict><key>WORKER_HOME</key><string>${home}</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>${path.join(home, "worker.log")}</string>
  <key>StandardErrorPath</key><string>${path.join(home, "worker.log")}</string>
</dict>
</plist>
<!-- launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/${label}.plist -->
`;
  }
  if (kind === "windows") {
    return `# PowerShell, as the worker's user (no administrator rights). Not run as part of this release; test it.
# Put STARKNET_WORKER_PRIVATE_KEY_REFILL in the user's environment (System Properties > Environment Variables)
# or in ${envFile} and load it from a wrapper script.
[Environment]::SetEnvironmentVariable("WORKER_HOME", "${home}", "User")
$action   = New-ScheduledTaskAction -Execute "${node}" -Argument '"${script}" start'
$trigger  = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$settings = New-ScheduledTaskSettingsSet -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) \`
  -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName "${name}" -Action $action -Trigger $trigger -Settings $settings
Start-ScheduledTask -TaskName "${name}"
`;
  }
  throw new Error("service kind must be systemd, launchd or windows");
}

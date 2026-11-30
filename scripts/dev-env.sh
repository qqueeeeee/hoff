# Source me: sets JAVA_HOME / ANDROID_HOME / PATH for local Android builds + emulator (Git Bash).
export JAVA_HOME="$(ls -d "/c/Program Files/Microsoft"/jdk-17* | head -1)"
export ANDROID_HOME="/c/Users/$USERNAME/AppData/Local/Android/Sdk"
export ANDROID_SDK_ROOT="$ANDROID_HOME"
export PATH="$JAVA_HOME/bin:$ANDROID_HOME/cmdline-tools/latest/bin:$ANDROID_HOME/platform-tools:$ANDROID_HOME/emulator:/c/Program Files/nodejs:$HOME/AppData/Local/winlibs/mingw64/bin:$HOME/.cargo/bin:$PATH"

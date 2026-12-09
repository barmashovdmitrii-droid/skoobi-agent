# Ubuntu's login profile resets PATH. Restore the active phone runtime.
if [ -x /opt/skoobi/node/bin/node ]; then
    case "$PATH" in
        /opt/skoobi/node/bin|/opt/skoobi/node/bin:*) ;;
        *) export PATH="/opt/skoobi/node/bin:$PATH" ;;
    esac
fi

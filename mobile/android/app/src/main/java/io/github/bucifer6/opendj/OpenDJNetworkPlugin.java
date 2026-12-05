package io.github.bucifer6.opendj;

import android.os.Build;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

/** Android 17 requires a runtime grant for connections to local media servers. */
@CapacitorPlugin(name = "OpenDJNetwork", permissions = {
    @Permission(alias = "lan", strings = {"android.permission.ACCESS_LOCAL_NETWORK"})
})
public class OpenDJNetworkPlugin extends Plugin {
    @PluginMethod
    public void requestLocalAccess(PluginCall call) {
        if (Build.VERSION.SDK_INT < 37 || getPermissionState("lan") == PermissionState.GRANTED) {
            call.resolve();
            return;
        }
        requestPermissionForAlias("lan", call, "afterLocalAccess");
    }

    @PermissionCallback
    private void afterLocalAccess(PluginCall call) {
        // Public media servers remain reachable even when the user declines LAN access.
        call.resolve();
    }
}

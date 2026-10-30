package com.crazyman28.forge;

import android.os.Bundle;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        // local plugin: background notifications for questions from the PC
        registerPlugin(ForgeNotifyPlugin.class);
        super.onCreate(savedInstanceState);
    }
}

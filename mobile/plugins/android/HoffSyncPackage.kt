package com.hoff.mobile

import com.facebook.react.BaseReactPackage
import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.module.model.ReactModuleInfo
import com.facebook.react.module.model.ReactModuleInfoProvider

class HoffSyncPackage : BaseReactPackage() {
  override fun getModule(name: String, reactContext: ReactApplicationContext): NativeModule? {
    return if (name == "HoffSyncBridge") HoffSyncModule(reactContext) else null
  }

  override fun getReactModuleInfoProvider(): ReactModuleInfoProvider {
    return object : ReactModuleInfoProvider {
      override fun getReactModuleInfos(): Map<String, ReactModuleInfo> = mapOf(
        "HoffSyncBridge" to ReactModuleInfo(
          "HoffSyncBridge",
          HoffSyncModule::class.java.name,
          false,
          false,
          false,
          false
        )
      )
    }
  }
}

package com.wirelessdropmobile

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import android.net.wifi.WifiManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.OpenableColumns
import com.facebook.react.ReactPackage
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.BaseActivityEventListener
import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.modules.core.DeviceEventManagerModule.RCTDeviceEventEmitter
import com.facebook.react.uimanager.ViewManager
import java.io.IOException
import java.net.Inet4Address
import java.util.concurrent.TimeUnit
import okhttp3.Call
import okhttp3.Callback
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.Response
import okio.BufferedSink

class WirelessDropPackage : ReactPackage {
  override fun createNativeModules(context: ReactApplicationContext): List<NativeModule> =
      listOf(WirelessDropModule(context))

  override fun createViewManagers(context: ReactApplicationContext): List<ViewManager<*, *>> =
      emptyList()
}

/**
 * Android adapters for system discovery, document access and streaming a content URI.
 * Connection and transfer state are managed by the React Native application.
 */
@Suppress("DEPRECATION")
class WirelessDropModule(private val context: ReactApplicationContext) :
    ReactContextBaseJavaModule(context) {
  private val main = Handler(Looper.getMainLooper())
  private val nsd = context.getSystemService(NsdManager::class.java)
  private val wifi = context.getSystemService(WifiManager::class.java)
  private val http = OkHttpClient.Builder()
      .connectTimeout(6, TimeUnit.SECONDS)
      .readTimeout(35, TimeUnit.SECONDS)
      .writeTimeout(30, TimeUnit.SECONDS)
      .followRedirects(false)
      .retryOnConnectionFailure(false)
      .build()
  private var scan: Scan? = null
  private var picker: Promise? = null

  private val activityListener = object : BaseActivityEventListener() {
    override fun onActivityResult(activity: Activity, code: Int, result: Int, data: Intent?) {
      if (code != PICK_FILE) return
      val promise = picker ?: return
      picker = null
      val uri = data?.data
      if (result != Activity.RESULT_OK || uri == null) {
        promise.resolve(null)
        return
      }

      http.dispatcher.executorService.execute {
        try {
          val selected = Arguments.createMap()
          selected.putString("uri", uri.toString())
          selected.putString("name", "Selected file")
          selected.putNull("size")
          context.contentResolver.query(
              uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null,
          )?.use { cursor ->
            if (cursor.moveToFirst()) {
              val name = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
              val size = cursor.getColumnIndex(OpenableColumns.SIZE)
              if (name >= 0 && !cursor.isNull(name)) selected.putString("name", cursor.getString(name))
              if (size >= 0 && !cursor.isNull(size) && cursor.getLong(size) >= 0) {
                selected.putDouble("size", cursor.getLong(size).toDouble())
              }
            }
          }
          promise.resolve(selected)
        } catch (error: Exception) {
          promise.reject("FILE_METADATA", "Couldn’t read the selected file.", error)
        }
      }
    }
  }

  init {
    context.addActivityEventListener(activityListener)
  }

  override fun getName() = "WirelessDropAndroid"

  @ReactMethod
  fun scanDevices(serviceType: String, promise: Promise) {
    main.post {
      if (scan != null) {
        promise.reject("SCAN_BUSY", "A device scan is already running.")
        return@post
      }
      val nextScan = Scan(promise)
      scan = nextScan
      nextScan.start(serviceType)
    }
  }

  private inner class Scan(private val promise: Promise) : NsdManager.DiscoveryListener {
    private val waiting = ArrayDeque<NsdServiceInfo>()
    private val devices = linkedMapOf<String, Pair<List<String>, Int>>()
    private val found = mutableSetOf<String>()
    private var resolving = false
    private var browsing = false
    private var lock: WifiManager.MulticastLock? = null
    private val timeout = Runnable { finish() }

    fun start(type: String) {
      try {
        if (Build.VERSION.SDK_INT <= 33) {
          lock = wifi?.createMulticastLock("WirelessDrop")?.apply { acquire() }
        }
        checkNotNull(nsd).discoverServices(type, NsdManager.PROTOCOL_DNS_SD, this)
        main.postDelayed(timeout, 4200)
      } catch (error: Exception) {
        finish("Couldn’t start automatic discovery.")
      }
    }

    override fun onDiscoveryStarted(type: String) {
      main.post {
        if (scan === this) browsing = true else stopBrowsing()
      }
    }

    override fun onStartDiscoveryFailed(type: String, error: Int) {
      main.post { finish("Couldn’t start automatic discovery.") }
    }

    override fun onStopDiscoveryFailed(type: String, error: Int) = Unit
    override fun onDiscoveryStopped(type: String) = Unit

    override fun onServiceFound(service: NsdServiceInfo) {
      main.post {
        if (scan !== this || !found.add(service.serviceName)) return@post
        waiting.add(service)
        resolveNext()
      }
    }

    override fun onServiceLost(service: NsdServiceInfo) {
      main.post {
        found.remove(service.serviceName)
        waiting.removeAll { it.serviceName == service.serviceName }
        devices.remove(service.serviceName)
      }
    }

    private fun resolveNext() {
      if (scan !== this || resolving || waiting.isEmpty()) return
      val service = waiting.removeFirst()
      resolving = true
      try {
        nsd?.resolveService(service, object : NsdManager.ResolveListener {
          override fun onResolveFailed(info: NsdServiceInfo, code: Int) {
            main.post {
              resolving = false
              resolveNext()
            }
          }

          override fun onServiceResolved(info: NsdServiceInfo) {
            main.post {
              if (scan !== this@Scan) return@post
              val hosts = if (Build.VERSION.SDK_INT >= 34) info.hostAddresses else listOfNotNull(info.host)
              val addresses = hosts.filterIsInstance<Inet4Address>()
                  .filterNot { it.isLoopbackAddress || it.isAnyLocalAddress }
                  .mapNotNull { it.hostAddress }
              if (info.serviceName in found && addresses.isNotEmpty()) {
                devices[info.serviceName] = addresses to info.port
              }
              resolving = false
              resolveNext()
            }
          }
        })
      } catch (_: IllegalArgumentException) {
        resolving = false
        resolveNext()
      }
    }

    private fun stopBrowsing() {
      try {
        nsd?.stopServiceDiscovery(this)
      } catch (_: IllegalArgumentException) {
        // The system already closed this discovery session.
      }
    }

    fun finish(error: String? = null) {
      if (scan !== this) return
      scan = null
      main.removeCallbacks(timeout)
      if (browsing) stopBrowsing()
      lock?.let { if (it.isHeld) it.release() }
      if (error != null) {
        promise.reject("DISCOVERY", error)
        return
      }
      val results = Arguments.createArray()
      for ((name, endpoint) in devices) {
        results.pushMap(Arguments.createMap().apply {
          putString("name", name)
          putInt("port", endpoint.second)
          putArray("addresses", Arguments.fromList(endpoint.first))
        })
      }
      promise.resolve(results)
    }
  }

  @ReactMethod
  fun pickFile(promise: Promise) {
    main.post {
      val activity = context.currentActivity
      if (activity == null || picker != null) {
        promise.reject("PICKER_UNAVAILABLE", "The Android file picker is unavailable.")
        return@post
      }
      val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
        addCategory(Intent.CATEGORY_OPENABLE)
        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        type = "*/*"
      }
      picker = promise
      try {
        activity.startActivityForResult(intent, PICK_FILE)
      } catch (error: Exception) {
        picker = null
        promise.reject("PICKER_UNAVAILABLE", "Couldn’t open the Android file picker.", error)
      }
    }
  }

  @ReactMethod
  fun sendFile(url: String, id: String, uri: String, size: Double, promise: Promise) {
    val body = object : RequestBody() {
      override fun contentType() = "application/octet-stream".toMediaType()
      override fun contentLength() = size.toLong()
      override fun isOneShot() = true

      override fun writeTo(sink: BufferedSink) {
        val input = context.contentResolver.openInputStream(Uri.parse(uri))
            ?: throw IOException("Couldn’t open the selected file.")
        input.use {
          val buffer = ByteArray(256 * 1024)
          var bytesSent = 0L
          var lastUpdate = 0L
          while (true) {
            val count = it.read(buffer)
            if (count == -1) break
            sink.write(buffer, 0, count)
            bytesSent += count
            val now = android.os.SystemClock.elapsedRealtime()
            if (now - lastUpdate >= 140) {
              lastUpdate = now
              context.getJSModule(RCTDeviceEventEmitter::class.java).emit(
                  "WirelessDropUploadProgress",
                  Arguments.createMap().apply {
                    putString("id", id)
                    putDouble("sent", bytesSent.toDouble())
                  },
              )
            }
          }
        }
      }
    }
    val request = Request.Builder().url(url).put(body).build()
    http.newCall(request).enqueue(object : Callback {
      override fun onFailure(call: Call, error: IOException) {
        promise.reject("UPLOAD", "Couldn’t finish sending the file. Check the PC and try again.", error)
      }

      override fun onResponse(call: Call, response: Response) {
        try {
          response.use {
            val result = it.body?.string().orEmpty()
            val data = org.json.JSONObject(result)
            if (it.isSuccessful) {
              promise.resolve(result)
            } else {
              promise.reject("UPLOAD", data.optString("message", "The PC couldn’t receive the file."))
            }
          }
        } catch (error: Exception) {
          promise.reject("UPLOAD", "The PC didn’t confirm that the file was saved.", error)
        }
      }
    })
  }

  override fun invalidate() {
    main.post { scan?.finish("Discovery stopped.") }
    http.dispatcher.cancelAll()
    context.removeActivityEventListener(activityListener)
    super.invalidate()
  }

  companion object {
    private const val PICK_FILE = 8765
  }
}

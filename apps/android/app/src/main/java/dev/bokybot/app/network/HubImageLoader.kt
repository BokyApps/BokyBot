package dev.bokybot.app.network

import android.content.Context
import coil3.ImageLoader
import coil3.disk.DiskCache
import coil3.memory.MemoryCache
import coil3.network.okhttp.OkHttpNetworkFetcherFactory
import okhttp3.OkHttpClient
import okio.Path.Companion.toOkioPath

object HubImageLoader {
  fun create(
    context: Context,
    authenticatedClient: OkHttpClient,
  ): ImageLoader {
    val appCtx = context.applicationContext
    return ImageLoader.Builder(appCtx)
      .components {
        add(OkHttpNetworkFetcherFactory(callFactory = { authenticatedClient }))
      }
      .memoryCache {
        MemoryCache.Builder()
          .maxSizePercent(appCtx, 0.20)
          .build()
      }
      .diskCache {
        DiskCache.Builder()
          .directory(appCtx.cacheDir.resolve("coil_images").toOkioPath())
          .maxSizeBytes(64L * 1024 * 1024)
          .build()
      }
      .build()
  }
}

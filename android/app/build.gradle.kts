plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "pro.iluxa.samosvaltest"
    compileSdk = 34

    defaultConfig {
        applicationId = "pro.iluxa.samosvaltest"
        minSdk = 26
        targetSdk = 34
        // Номер сборки оболочки задаёт tools/build-apk.sh: он монотонно растёт
        // с каждым коммитом, поэтому обновление поверх установленного проходит.
        versionCode = (project.findProperty("VERSION_CODE") as String?)?.toInt() ?: 1
        versionName = (project.findProperty("VERSION_NAME") as String?) ?: "1.0.0"
    }

    signingConfigs {
        // Ключ подписи лежит вне репозитория: /home/iluxa/samosval-secrets.
        // Путь и пароли приходят через gradle.properties (см. build-apk.sh).
        create("release") {
            val storePath = (project.findProperty("SAMOSVAL_KEYSTORE") as String?) ?: ""
            if (storePath.isNotEmpty()) {
                storeFile = file(storePath)
                storePassword = project.findProperty("SAMOSVAL_KEYSTORE_PASSWORD") as String?
                keyAlias = project.findProperty("SAMOSVAL_KEY_ALIAS") as String?
                keyPassword = project.findProperty("SAMOSVAL_KEY_PASSWORD") as String?
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            signingConfig = if ((project.findProperty("SAMOSVAL_KEYSTORE") as String?)?.isNotEmpty() == true) {
                signingConfigs.getByName("release")
            } else {
                signingConfigs.getByName("debug")
            }
        }
        debug {
            applicationIdSuffix = ".debug"
            versionNameSuffix = "-debug"
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions {
        jvmTarget = "17"
    }
    buildFeatures {
        buildConfig = true
    }
    // Комплект приложения кладётся в assets/www и не сжимается: оболочка
    // распаковывает его при первом запуске.
    androidResources {
        noCompress += listOf("json", "html", "js", "mjs", "css", "svg", "ttf", "webmanifest")
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("androidx.webkit:webkit:1.11.0")
    implementation("androidx.work:work-runtime-ktx:2.9.0")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.8.1")
}

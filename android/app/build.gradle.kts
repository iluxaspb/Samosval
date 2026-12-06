plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "pro.iluxa.samosvaltest"
    compileSdk = 36

    defaultConfig {
        applicationId = "pro.iluxa.samosvaltest"
        minSdk = 26
        // targetSdk задаётся у каждой сборки отдельно (см. productFlavors):
        // у тестовой — 34, у сборки для Play — 36.
        // Номер сборки оболочки задаёт tools/build-apk.sh: он монотонно растёт
        // с каждым коммитом, поэтому обновление поверх установленного проходит.
        versionCode = (project.findProperty("VERSION_CODE") as String?)?.toInt() ?: 1
        versionName = (project.findProperty("VERSION_NAME") as String?) ?: "1.0.0"
    }

    // Две сборки из одного кода:
    //  - direct — APK тестового канала со своим сервером: обновляет и
    //    содержимое, и сам себя (страница /apk/); имя не «test»: Gradle
    //    запрещает имена flavor, начинающиеся с test (это androidTest);
    //  - play — сборка для Google Play: обновления приходят только из Play,
    //    поэтому права на установку APK и самообновление в ней выключены
    //    (правило Play «Device and network abuse»). Свой applicationId, чтобы
    //    обе сборки могли стоять на телефоне рядом.
    flavorDimensions += "channel"
    productFlavors {
        create("direct") {
            dimension = "channel"
            applicationId = "pro.iluxa.samosvaltest"
            buildConfigField("boolean", "PLAY_BUILD", "false")
            resValue("string", "app_name", "Самосвал Тест")
            // Тестовая сборка остаётся на 34. С 35 Android включает режим
            // «во весь экран» (edge-to-edge) принудительно: окно рисуется под
            // шторкой и нижней панелью, и приложение «вылезает» за них
            // (замечание владельца 06.12.2026). В Play эту сборку не отдаём,
            // поэтому требование магазина к ней не относится.
            targetSdk = 34
        }
        create("play") {
            dimension = "channel"
            applicationId = "pro.iluxa.samosval"
            buildConfigField("boolean", "PLAY_BUILD", "true")
            resValue("string", "app_name", "Самосвал")
            // Google Play с 31.08.2026 не принимает новые приложения и
            // обновления ниже API 36 (Android 16).
            targetSdk = 36
        }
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
    // Юнит-тесты JVM: проверяют чистую логику оболочки (например, склейку
    // относительного адреса обновления), не требуя телефона.
    testImplementation("junit:junit:4.13.2")
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("androidx.webkit:webkit:1.11.0")
    implementation("androidx.work:work-runtime-ktx:2.9.0")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.8.1")
}

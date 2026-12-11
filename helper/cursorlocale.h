#ifndef QTUI_CURSORLOCALE_H
#define QTUI_CURSORLOCALE_H

#include <QCursor>
#include <QLocale>
#include <QMetaEnum>
#include <QMap>
#include <QSet>
#include <QJsonObject>
#include <QJsonArray>
#include <algorithm>

namespace qtui {
inline QLocale::Country countryOf(const QLocale &locale) {
#if QT_VERSION >= QT_VERSION_CHECK(6, 2, 0)
    return locale.territory();
#else
    return locale.country();
#endif
}
inline QString countryLabel(QLocale::Country country) {
#if QT_VERSION >= QT_VERSION_CHECK(6, 2, 0)
    return QLocale::territoryToString(country);
#else
    return QLocale::countryToString(country);
#endif
}
inline QString countryKey(const QLocale &locale) {
    return QString::fromLatin1(QMetaEnum::fromType<QLocale::Country>().valueToKey(int(countryOf(locale))));
}
inline QString languageKey(const QLocale &locale) {
    return QString::fromLatin1(QMetaEnum::fromType<QLocale::Language>().valueToKey(int(locale.language())));
}
inline QString cursorKey(const QCursor &cursor) {
    return QString::fromLatin1(QMetaEnum::fromType<Qt::CursorShape>().valueToKey(int(cursor.shape())));
}
inline QJsonObject localeParts(const QLocale &locale) {
    return {{QStringLiteral("language"), languageKey(locale)}, {QStringLiteral("country"), countryKey(locale)}};
}
// Enumerate supported combinations, not all enum constants (some are aliases or have no locale data).
// XML expects enum keys such as UnitedStates; labels such as "United States" are display-only.
inline QJsonObject localeCatalog() {
    QJsonObject languages, countries, defaults, choices;
    QMap<QString, QSet<QString>> grouped;
    auto locales = QLocale::matchingLocales(QLocale::AnyLanguage, QLocale::AnyScript, QLocale::AnyCountry);
    locales.prepend(QLocale::c());
    for (const auto &locale : locales) {
        const QString language = languageKey(locale), country = countryKey(locale);
        if (language.isEmpty() || country.isEmpty()) { continue; }
        grouped[language].insert(country);
        if (!languages.contains(language)) {
            languages[language] = QLocale::languageToString(locale.language());
            defaults[language] = countryKey(QLocale(locale.language()));
        }
        countries[country] = countryLabel(countryOf(locale));
    }
    auto sorted = [](QStringList keys, const QJsonObject &labels) {
        std::sort(keys.begin(), keys.end(), [&](const QString &a, const QString &b) {
            const int cmp = QString::localeAwareCompare(labels.value(a).toString(), labels.value(b).toString());
            return cmp == 0 ? a < b : cmp < 0;
        });
        return QJsonArray::fromStringList(keys);
    };
    for (auto it = grouped.constBegin(); it != grouped.constEnd(); ++it) {
        choices[it.key()] = sorted(it.value().values(), countries);
    }
    return {{QStringLiteral("languages"), sorted(languages.keys(), languages)},
            {QStringLiteral("countries"), sorted(countries.keys(), countries)},
            {QStringLiteral("countryDefaults"), defaults}, {QStringLiteral("countriesFor"), choices},
            {QStringLiteral("languageLabels"), languages}, {QStringLiteral("countryLabels"), countries}};
}
}
#endif

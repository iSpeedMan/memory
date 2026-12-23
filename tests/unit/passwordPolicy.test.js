'use strict';

// Аудит 7 (security), P2: единая парольная политика. Проверяются все точки
// задания пароля через один модуль utils/passwordPolicy: минимум 12 символов
// (унификация с требованием к первому администратору) и верхний предел
// 72 байта (bcrypt молча усекает хвост длиннее 72 байт).

const { MIN_PASSWORD_LENGTH, MAX_PASSWORD_BYTES, passwordErrorKey } = require('../../utils/passwordPolicy');

describe('passwordPolicy', () => {
    test('minimum length is 12 and aligned with the admin policy in conf.js', () => {
        expect(MIN_PASSWORD_LENGTH).toBe(12);
        expect(MAX_PASSWORD_BYTES).toBe(72);
    });

    test('missing or non-string password is rejected as too short', () => {
        expect(passwordErrorKey(undefined)).toBe('password_too_short');
        expect(passwordErrorKey(null)).toBe('password_too_short');
        expect(passwordErrorKey(123456789012)).toBe('password_too_short');
    });

    test('password of 11 characters is rejected, 12 is accepted', () => {
        expect(passwordErrorKey('a'.repeat(11))).toBe('password_too_short');
        expect(passwordErrorKey('a'.repeat(12))).toBeNull();
    });

    test('password longer than 72 bytes is rejected (bcrypt truncation)', () => {
        expect(passwordErrorKey('a'.repeat(72))).toBeNull();
        expect(passwordErrorKey('a'.repeat(73))).toBe('password_too_long');
    });

    test('byte limit counts UTF-8 bytes, not characters', () => {
        // Кириллица — 2 байта на символ: 40 «символов», но 80 байт > 72
        expect(passwordErrorKey('ж'.repeat(40))).toBe('password_too_long');
        // 36 кириллических символов = 72 байта ровно — допустимо
        expect(passwordErrorKey('ж'.repeat(36))).toBeNull();
    });
});

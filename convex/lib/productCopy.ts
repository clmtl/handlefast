import type { SavLanguage } from "./savCopy";

const questions = {
  fr: [
    "Pourriez-vous nous préciser l’âge de votre bébé et sa taille actuelle en centimètres ?",
    "Combien mesure votre bébé en centimètres ?",
    "Quel âge a votre bébé ?",
    "Quelle est la longueur du pied, du talon à l’orteil le plus long, en centimètres ?",
    "Quel est votre tour de taille en centimètres ?",
    "Voici la photo de cette version sur notre boutique.",
  ],
  es: [
    "¿Qué edad tiene tu bebé y cuánto mide en centímetros?",
    "¿Cuánto mide tu bebé en centímetros?",
    "¿Qué edad tiene tu bebé?",
    "¿Cuánto mide el pie en centímetros desde el talón hasta el dedo más largo?",
    "¿Cuál es tu contorno de cintura en centímetros?",
    "Aquí tienes la foto de esta versión de nuestra tienda.",
  ],
  de: [
    "Wie alt ist Ihr Baby und wie groß ist es in Zentimetern?",
    "Wie groß ist Ihr Baby in Zentimetern?",
    "Wie alt ist Ihr Baby?",
    "Wie lang ist der Fuß von der Ferse bis zum längsten Zeh in Zentimetern?",
    "Wie groß ist Ihr Taillenumfang in Zentimetern?",
    "Hier finden Sie das Foto dieser Variante aus unserem Shop.",
  ],
  en: [
    "How old is your baby and how tall are they in centimetres?",
    "How tall is your baby in centimetres?",
    "How old is your baby?",
    "How long is the foot from the heel to the longest toe in centimetres?",
    "What is your waist measurement in centimetres?",
    "Here is the photo of this version from our shop.",
  ],
  it: [
    "Quanti mesi ha il tuo bambino e quanto misura in centimetri?",
    "Quanto misura il tuo bambino in centimetri?",
    "Quanti mesi ha il tuo bambino?",
    "Quanto misura il piede dal tallone al dito più lungo in centimetri?",
    "Qual è la circonferenza della vita in centimetri?",
    "Ecco la foto di questa variante nel nostro negozio.",
  ],
  pt: [
    "Qual é a idade e a altura do seu bebé em centímetros?",
    "Quanto mede o seu bebé em centímetros?",
    "Que idade tem o seu bebé?",
    "Quanto mede o pé em centímetros do calcanhar até ao dedo mais comprido?",
    "Qual é o seu perímetro da cintura em centímetros?",
    "Aqui está a fotografia desta versão na nossa loja.",
  ],
  nl: [
    "Hoe oud is uw baby en hoe lang is uw baby in centimeters?",
    "Hoe lang is uw baby in centimeters?",
    "Hoe oud is uw baby?",
    "Hoe lang is de voet in centimeters van de hiel tot de langste teen?",
    "Wat is uw tailleomtrek in centimeters?",
    "Hier vindt u de foto van deze uitvoering uit onze winkel.",
  ],
};
export function productCopy(
  lang: SavLanguage,
  key: "age_height" | "height" | "age" | "foot" | "waist" | "photo",
) {
  return questions[lang][{ age_height: 0, height: 1, age: 2, foot: 3, waist: 4, photo: 5 }[key]];
}

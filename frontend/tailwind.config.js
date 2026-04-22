/** @type {import('tailwindcss').Config} */
module.exports = {
  content: ["./*.html"],
  theme: {
    extend: {
      colors: {
        slate: {
          950: "#020617",
        },
        "en-red": "#C5013D",
        "en-gray": "#6D7176",
      },
    },
  },
  plugins: [],
};

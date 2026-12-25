import Vue from "vue";
import VCalendar from "v-calendar";
import VueMoment from "vue-moment";
import "@materializecss/materialize";
import "@materializecss/materialize/dist/css/materialize.min.css";
import "@polymer/paper-dropdown-menu/paper-dropdown-menu.js";
import "@polymer/paper-item/paper-item.js";
import "@polymer/paper-listbox/paper-listbox.js";
import App from "./App.vue";
import router from "./router";
import store from "./store";

Vue.use(VueMoment);
Vue.use(VCalendar, {
  componentPrefix: "vc"
});

Vue.config.productionTip = false;
new Vue({ router, store, render: h => h(App) }).$mount("#app");
